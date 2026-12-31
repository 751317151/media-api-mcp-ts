import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { type ConfigInput, parseConfig, resolveModel } from '../src/core/config.js';
import { presetConfig, presets } from '../src/providers/presets.js';
import { setLocale } from '../web/i18n.js';
import {
  actions,
  createDraft,
  differentReferences,
  editDraft,
  envName,
  formActions,
  formLabel,
  getOperation,
  normalizedBase,
  referenceMode,
  removeProfile,
  replaceProfile,
  routePreview,
  saveDraft,
  setReferenceMode,
  templates,
  toggleAction,
  toggleReferences,
  updateDraftOperation,
  updateOperation,
} from '../web/profile.js';

const readExample = async (name: string): Promise<ConfigInput> =>
  JSON.parse(await readFile(`examples/${name}.json`, 'utf8'));

describe('visual API profile editor', () => {
  it('replaces only the selected profile JSON and retains compatible defaults and shared settings', () => {
    const one = {
      base_url: 'https://one.example/v1',
      model: 'a',
      images: { generate: { path: 'create' }, edit: { path: 'edit' } },
    };
    const two = {
      base_url: 'https://two.example/v1',
      model: 'b',
      images: { generate: { path: 'create' } },
    };
    const cfg: ConfigInput = {
      version: 2,
      default: 'two',
      defaults: { image: 'two', edit: 'one' },
      profiles: { one, two },
      history_days: 15,
      budget: { max_count: 2 },
    };
    const copy = structuredClone(cfg);
    const change = { ...one, model: 'new', images: { generate: { path: 'new' } } };
    const result = replaceProfile(cfg, 'one', JSON.stringify(change));
    expect(result).toEqual({ ...copy, profiles: { one: change, two }, defaults: { image: 'two' } });
    expect(cfg).toEqual(copy);
    expect(() => replaceProfile(cfg, 'one', '{')).toThrow(/JSON/);
    for (const bad of [
      'null',
      '{}',
      '[]',
      '{"base_url":123}',
      '{"base_url":"file:///invalid"}',
      JSON.stringify(cfg),
    ])
      expect(() => replaceProfile(cfg, 'one', bad)).toThrow(/base_url/);
    expect(() => replaceProfile(cfg, 'gone', JSON.stringify(two))).toThrow(/base_url/);
  });
  it('recognizes complete endpoints without changing unrelated base URLs', () => {
    const d = createDraft(null);
    d.profile.base_url = 'https://proxy.example/v1/images/generations/';
    expect(routePreview(d.profile, 'image')).toBe('https://proxy.example/v1/images/generations');
    expect(saveDraft(null, d).profiles.studio?.base_url).toBe('https://proxy.example/v1');
    d.profile.base_url = 'https://proxy.example/images/generations/v1';
    expect(saveDraft(null, d).profiles.studio?.base_url).toBe(d.profile.base_url);
    d.profile = updateOperation(d.profile, 'image', { path: 'jobs' });
    d.profile.base_url = 'https://proxy.example/v1/jobs';
    expect(saveDraft(null, d).profiles.studio?.base_url).toBe(d.profile.base_url);
  });
  it('builds an image configuration without putting a key in the file', () => {
    const draft = createDraft(null);
    draft.name = ' my_studio ';
    draft.profile.base_url = ' https://example.org/v1/ ';
    draft.profile.model = ' sample ';
    expect(routePreview(draft.profile, 'image')).toBe('https://example.org/v1/images/generations');
    const raw = saveDraft(null, draft);
    const cfg = parseConfig(raw);
    expect(cfg.default).toBe('my_studio');
    expect(resolveModel(cfg, 'image', {}).model).toBe('sample');
    expect(raw.profiles.my_studio?.auth).toEqual({ type: 'bearer' });
    expect(envName('my-studio')).toBe('MY_STUDIO_API_KEY');
  });
  it('keeps original JSON, custom mappings and per-capability defaults on edit', async () => {
    for (const file of [...presets, 'multimedia', 'profiles', 'basic']) {
      const cfg = await readExample(file);
      const before = structuredClone(cfg);
      for (const name of Object.keys(cfg.profiles)) {
        const draft = editDraft(cfg, name);
        expect(saveDraft(cfg, draft)).toEqual(cfg);
        draft.profile.base_url = 'https://another.example/v2';
        const changed = saveDraft(cfg, draft);
        expect(changed).toEqual({
          ...cfg,
          profiles: {
            ...cfg.profiles,
            [name]: { ...cfg.profiles[name], base_url: draft.profile.base_url },
          },
        });
        expect(() => parseConfig(changed)).not.toThrow();
      }
      expect(cfg).toEqual(before);
    }
  });
  it('allows two profiles using the same preset and never modifies the preset', async () => {
    const cfg = await readExample('runway');
    const first = cfg.profiles.runway;
    const draft = createDraft(cfg, 'runway', first);
    expect(draft.name).toBe('runway_2');
    expect(draft.profile.auth?.key_env).toBeUndefined();
    expect(first?.auth?.key_env).toBe('RUNWAYML_API_SECRET');
    draft.profile.model = 'second';
    const saved = saveDraft(cfg, draft);
    expect(saved.profiles.runway).toEqual(first);
    expect(saved.profiles.runway_2?.videos).toEqual(first?.videos);
    expect(resolveModel(parseConfig(saved), 'video', {}).name).toBe('runway');
  });
  it('enables all operations, preserves mappings across toggles and drops empty groups', () => {
    let d = createDraft(null);
    d.profile.base_url = 'http://127.0.0.1:9000';
    for (const a of actions) if (!d.active.includes(a)) d = toggleAction(d, a);
    for (const a of actions) expect(getOperation(d.profile, a)?.path).toBeTruthy();
    const cfg = parseConfig(saveDraft(null, d));
    for (const a of actions) expect(resolveModel(cfg, a, {}).name).toBe(d.name);
    d.profile = updateOperation(d.profile, 'video', {
      path: '/render',
      model: 'v2',
      poll: { path: 'jobs/{id}' },
    });
    d = toggleAction(toggleAction(d, 'video'), 'video');
    expect(routePreview(d.profile, 'video')).toBe('http://127.0.0.1:9000/render');
    for (const a of actions) if (a !== 'video') d = toggleAction(d, a);
    const raw = saveDraft(null, d);
    expect(raw.profiles[d.name]?.images).toBeUndefined();
    expect(raw.profiles[d.name]?.audio).toBeUndefined();
    expect(resolveModel(parseConfig(raw), 'video', {}).op.poll?.path).toBe('jobs/{id}');
  });
  it('updates route references when renaming, disabling and removing a profile', async () => {
    const cfg = (await presetConfig('openai,gemini,runway,elevenlabs')) as ConfigInput;
    const d = toggleAction(editDraft(cfg, 'openai'), 'edit');
    d.name = 'gateway';
    const next = saveDraft(cfg, d);
    expect(next.default).toBe('gateway');
    expect(next.defaults?.image).toBe('gateway');
    expect(next.defaults?.edit).not.toBe('gateway');
    expect(resolveModel(parseConfig(next), 'edit', {}).name).toBe('gemini');
    const after = removeProfile(next, 'gateway');
    expect(after?.default).toBe('gemini');
    expect(resolveModel(parseConfig(after), 'image', {}).name).toBe('gemini');
    expect(removeProfile(await readExample('gemini'), 'gemini')).toBeNull();
  });
  it('opts legacy profiles into independent image-to-image routes without altering their edit template', async () => {
    const cfg = await readExample('gemini');
    const images = cfg.profiles.gemini?.images;
    if (!images?.edit) throw Error('Missing example');
    delete images.from_image;
    const before = structuredClone(cfg);
    expect(() => resolveModel(parseConfig(cfg), 'image_to_image', {})).toThrow();
    let d = toggleAction(editDraft(cfg, 'gemini'), 'image_to_image');
    const op = getOperation(d.profile, 'image_to_image');
    expect(op?.body).toEqual(images.edit.body);
    expect(op?.body).not.toBe(d.profile.images?.edit?.body);
    d.profile = updateOperation(d.profile, 'image_to_image', { model: 'new-model' });
    d = toggleAction(toggleAction(d, 'image_to_image'), 'image_to_image');
    const raw = saveDraft(cfg, d);
    expect(raw.profiles.gemini?.images?.edit).toEqual(images.edit);
    expect(resolveModel(parseConfig(raw), 'image_to_image', {}).model).toBe('new-model');
    expect(cfg).toEqual(before);
    expect(saveDraft(raw, toggleAction(editDraft(raw, 'gemini'), 'image_to_image'))).toEqual(cfg);
  });
  it('edits one shared reference form while retaining both MCP capabilities and separate default routes', async () => {
    const cfg = await readExample('openai');
    cfg.defaults = { image_to_image: 'openai', edit: 'openai' };
    const d = editDraft(cfg, 'openai');
    expect(referenceMode(d)).toBe('shared');
    expect(formActions(d)).toEqual(['image', 'image_to_image']);
    expect(formLabel(d, 'image_to_image')).toBe('图生图 / 图片编辑');
    expect(formLabel(d, 'image')).toBe('文生图');
    const changed = updateDraftOperation(d, 'image_to_image', {
      path: '/render',
      model: 'override',
      max_input_images: 3,
      params: { strength: { type: 'number', min: 0, max: 1, default: 0.35 } },
    });
    const saved = saveDraft(cfg, updateDraftOperation(changed, 'edit', { models: ['alternative'] }));
    expect(saved.defaults).toEqual(cfg.defaults);
    expect(saved.profiles.openai?.images?.from_image).toEqual(saved.profiles.openai?.images?.edit);
    expect(saved.profiles.openai?.images?.edit?.params).not.toBe(
      saved.profiles.openai?.images?.from_image?.params,
    );
    for (const action of ['edit', 'image_to_image'] as const) {
      const route = resolveModel(parseConfig(saved), action, {});
      expect(route.model).toBe('override');
      expect(route.op).toMatchObject({ path: '/render', max_input_images: 3, models: ['alternative'] });
    }
    expect(saveDraft(cfg, d)).toEqual(cfg);
  });
  it('preserves different custom upload templates on the same path, including after toggling both off and back on', async () => {
    for (const template of ['gemini', 'flux']) {
      const cfg = await readExample(template);
      const draft = editDraft(cfg, template);
      expect(differentReferences(draft.profile)).toBe(true);
      expect(referenceMode(draft)).toBe('separate');
      expect(formActions(draft)).toEqual(draft.active);
      const hidden = toggleReferences(draft);
      expect(referenceMode(hidden)).toBeUndefined();
      const restored = toggleReferences(hidden);
      expect(saveDraft(cfg, restored)).toEqual(cfg);
      const changed = updateDraftOperation(restored, 'edit', { path: 'retouch' });
      expect(changed.profile.images?.from_image).toEqual(draft.profile.images?.from_image);
      expect(changed.profile.images?.edit?.path).toBe('retouch');
      const merged = setReferenceMode(changed, 'shared');
      expect(merged.profile.images?.edit).toEqual(draft.profile.images?.from_image);
      expect(merged.profile.images?.edit).not.toBe(merged.profile.images?.from_image);
      expect(referenceMode(merged)).toBe('shared');
      const split = setReferenceMode(merged, 'separate');
      expect(referenceMode(split)).toBe('separate');
      expect(updateDraftOperation(split, 'image_to_image', { model: 'new' }).profile.images?.edit).toEqual(
        merged.profile.images?.edit,
      );
    }
  });
  it('keeps single-capability profiles single until sharing is explicitly selected', async () => {
    for (const mode of ['edit', 'image_to_image'] as const) {
      const cfg = await readExample('gemini');
      const images = cfg.profiles.gemini?.images;
      if (!images) throw Error('Missing image settings');
      delete images.response_format;
      if (mode === 'edit') delete images.from_image;
      else delete images.edit;
      const draft = editDraft(cfg, 'gemini');
      expect(referenceMode(draft)).toBe(mode);
      const restored = toggleReferences(toggleReferences(draft));
      expect(saveDraft(cfg, restored)).toEqual(cfg);
      const source = getOperation(draft.profile, mode);
      const merged = setReferenceMode(draft, 'shared');
      for (const action of ['edit', 'image_to_image'] as const) {
        expect(getOperation(merged.profile, action)).toEqual(source);
        expect(getOperation(setReferenceMode(draft, 'separate').profile, action)).toEqual(source);
      }
      expect(saveDraft(cfg, setReferenceMode(merged, mode))).toEqual(cfg);
      expect(parseConfig(saveDraft(cfg, merged)).profiles.gemini?.images?.edit).toBeDefined();
    }
  });
  it('starts new reference endpoints shared and restores unsaved model changes across capability toggles', () => {
    const draft = toggleReferences(createDraft(null));
    expect(referenceMode(draft)).toBe('shared');
    expect(draft.profile.images?.edit).toEqual({ path: 'images/edits', transport: 'multipart' });
    const copy = updateDraftOperation(draft, 'image', { model: 'other' });
    expect(copy.profile.images?.edit).toEqual(draft.profile.images?.edit);
    const single = setReferenceMode(copy, 'edit');
    const updated = updateDraftOperation(single, 'edit', { model: 'editing' });
    const restored = toggleReferences(toggleReferences(updated));
    expect(referenceMode(restored)).toBe('edit');
    expect(restored.profile.images?.edit?.model).toBe('editing');
    expect(restored.profile.images?.from_image?.model).toBeUndefined();
    expect(setReferenceMode(restored, 'shared').profile.images?.from_image?.model).toBe('editing');
  });
  it('saves a reference-only profile, normalizes its URL and explains invalid fields', () => {
    const draft = toggleAction(toggleAction(createDraft(null), 'image'), 'image_to_image');
    draft.profile.base_url = 'https://proxy.example/v1/images/edits';
    expect(routePreview(draft.profile, 'image_to_image')).toBe(draft.profile.base_url);
    const cfg = parseConfig(saveDraft(null, draft));
    expect(resolveModel(cfg, 'image_to_image', {}).op.transport).toBe('multipart');
    expect(() => resolveModel(cfg, 'image', {})).toThrow();
    draft.profile = updateOperation(draft.profile, 'image_to_image', { image_field: 'model' });
    expect(() => saveDraft(null, draft)).toThrow(/参考图字段名/);
  });
  it('keeps the previous unique route when a second provider adds the same capability', async () => {
    const cfg = await readExample('multimedia');
    delete cfg.defaults;
    const d = createDraft(cfg, 'runway', (await readExample('runway')).profiles.runway);
    expect(resolveModel(parseConfig(saveDraft(cfg, d)), 'video', {}).name).toBe('video_batch');
  });
  it('shows concrete errors for invalid values and duplicates without changing saved state', async () => {
    const cfg = await readExample('openai');
    const d = createDraft(cfg);
    for (const name of [
      'constructor',
      'prototype',
      '__proto__',
      '1ui',
      '空 格',
      'a'.repeat(49),
      'openai',
    ]) {
      d.name = name;
      expect(() => saveDraft(cfg, d)).toThrow(/名称|已存在/);
    }
    d.name = 'custom';
    for (const url of [
      '',
      'https://api.example/v1?key=hidden',
      'http://api.example/v1',
      'https://user@api.example',
      'oops',
    ]) {
      d.profile.base_url = url;
      expect(() => saveDraft(cfg, d)).toThrow(/地址/);
    }
    d.profile.base_url = 'https://example.org';
    d.profile.auth = { type: 'header', header: 'bad key' };
    expect(() => saveDraft(cfg, d)).toThrow(/请求头/);
    d.profile.auth = { type: 'bearer', key_env: 'not-key' };
    expect(() => saveDraft(cfg, d)).toThrow(/环境变量/);
    d.profile.auth = { type: 'none' };
    expect(() => saveDraft(cfg, toggleAction(d, 'image'))).toThrow(/能力/);
    d.profile = updateOperation(d.profile, 'image', { path: 'https://invalid.test' });
    expect(() => saveDraft(cfg, d)).toThrow(/路径/);
    d.profile = updateOperation(d.profile, 'image', { path: 'images', poll: { path: 'jobs' } });
    expect(() => saveDraft(cfg, d)).toThrow('{id}');
    expect(cfg).toEqual(await readExample('openai'));
  });
  it('previews model and voice substitutions and excludes URL parameters and credentials', async () => {
    const gemini = (await readExample('gemini')).profiles.gemini;
    const audio = (await readExample('elevenlabs')).profiles.elevenlabs;
    if (!gemini || !audio) throw Error('Missing example');
    expect(routePreview(gemini, 'image')).toContain(`/models/${gemini.model}:generateContent`);
    expect(routePreview(gemini, 'image_to_image', gemini.base_url, 'override')).toContain(
      '/models/override:generateContent',
    );
    expect(routePreview(audio, 'speech')).toContain(`/text-to-speech/${audio.audio?.voice}`);
    expect(routePreview({ ...audio, base_url: 'https://example.org/?token=hidden' }, 'speech')).toBe('');
    expect(routePreview(audio, 'video')).toBe('');
  });
  it('rejects stale model settings, poll timing, reference fields and missing formats', async () => {
    const base = createDraft(null);
    base.profile.base_url = 'https://example.org/v1';
    const withSettings = structuredClone(base);
    withSettings.profile.images = {
      ...withSettings.profile.images,
      generate: {
        ...withSettings.profile.images?.generate,
        path: 'images/generations',
        model_settings: [{ model: 'removed-model' }],
      },
    };
    expect(() => saveDraft(null, withSettings)).toThrow(/已移除模型/);
    const slowPoll = structuredClone(base);
    slowPoll.profile = updateOperation(slowPoll.profile, 'image', {
      poll: { path: 'jobs/{id}', interval: 700 },
    });
    expect(() => saveDraft(null, slowPoll)).toThrow(/轮询间隔/);
    const emptyReady = structuredClone(base);
    emptyReady.profile = updateOperation(emptyReady.profile, 'image', {
      poll: { path: 'jobs/{id}', interval: 1, ready: [] },
    });
    expect(() => saveDraft(null, emptyReady)).toThrow(/成功状态/);
    const missingFormat = structuredClone(base);
    missingFormat.profile = updateOperation(missingFormat.profile, 'image_to_image', {
      path: 'images/edits',
      transport: 'json',
    });
    missingFormat.active = actions.filter(
      (a) => missingFormat.active.includes(a) || a === 'image_to_image',
    );
    expect(() => saveDraft(null, missingFormat)).toThrow(/参考图格式/);
    const fieldClash = structuredClone(missingFormat);
    fieldClash.profile.images = {
      ...fieldClash.profile.images,
      from_image: {
        path: 'images/edits',
        transport: 'multipart',
        params: { image: { type: 'string' } },
      },
    };
    expect(() => saveDraft(null, fieldClash)).toThrow(/参考图字段名/);
    const cfg = parseConfig(await readExample('openai'));
    const openai = cfg.profiles.openai;
    if (!openai) throw Error('Missing openai profile');
    expect(() => editDraft(cfg, 'missing')).toThrow(/所选接口已不存在/);
    expect(normalizedBase({ base_url: 'not a url' }, ['image'])).toBe('not a url');
    const draft = createDraft(cfg);
    expect(draft.name).toBe('studio');
    const named = {
      version: 2 as const,
      default: 'openai',
      profiles: {
        ...cfg.profiles,
        studio: openai,
        studio_2: openai,
      },
    };
    expect(createDraft(named).name).toBe('studio_3');
    // 默认路由指向已移除接口时清理；保留空的 defaults 字段。
    const routed = {
      ...cfg,
      defaults: { image: 'openai', video: 'openai' },
    };
    expect(removeProfile(routed, 'openai')).toBeNull();
    const multi = {
      version: 2 as const,
      default: 'first',
      profiles: { first: openai, second: openai },
      defaults: { image: 'first' },
    };
    const removed = removeProfile(multi, 'first');
    expect(removed?.default).toBe('second');
    expect(removed?.defaults).toEqual({});
  });
  it('renders template names in both interface languages', () => {
    try {
      setLocale('en');
      for (const name of Object.keys(templates)) expect(templates[name]).not.toMatch(/[\u4e00-\u9fff]/);
      setLocale('zh');
      for (const name of Object.keys(templates)) expect(templates[name]).toMatch(/[\u4e00-\u9fff]/);
    } finally {
      setLocale('zh');
    }
  });
});
