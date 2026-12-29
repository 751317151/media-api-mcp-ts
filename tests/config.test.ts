import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { acceptsImages, actions, imageEncodings } from '../src/core/capabilities.js';
import { configPath, loadConfig, parseConfig, resolveModel, schema, starter } from '../src/core/config.js';
import { assets, jobId, prepare, render, stateOf } from '../src/providers/adapter.js';
import { sandbox } from './support.js';

const read = (name: string) => JSON.parse(readFileSync(`examples/${name}.json`, 'utf8'));
const basic = () => read('basic');
const profiles = () => read('profiles');

describe('operation model settings', () => {
  it.each([
    [{ model: 'unlisted' }],
    [{ model: 'demo' }, { model: 'demo' }],
    [{ model: 'demo', max_input_images: 1 }],
    [{ model: 'demo', sizes: ['512x512'] }],
    [{ model: 'demo', voice: 'default' }],
    [{ model: 'demo', max_count: 5 }],
    [{ model: 'demo', tags: ['  '] }],
    [{ model: 'demo', path: 'other' }],
  ])('rejects inconsistent or unsafe settings %#', (...model_settings) => {
    const config = starter('https://api.example.test', 'demo');
    Object.assign(config.profiles.default?.images.generate ?? {}, { model_settings });
    expect(() => parseConfig(config)).toThrow();
  });
  it('keeps unknown prices separate from zero and resolves per-model video defaults', () => {
    const cfg = parseConfig({
      default: 'film',
      profiles: {
        film: {
          base_url: 'https://api.example.test',
          model: 'movie',
          videos: {
            generate: {
              path: 'video',
              cost_usd: 1,
              models: ['free', 'custom'],
              model_settings: [
                { model: 'free', cost_usd: 0 },
                { model: 'custom', cost_usd: null, sizes: ['800x600'], size: '800x600' },
              ],
            },
          },
        },
      },
    });
    expect(resolveModel(cfg, 'video', { model: 'free' }).op.cost_usd).toBe(0);
    const custom = resolveModel(cfg, 'video', { model: 'custom' });
    expect(custom.op.cost_usd).toBeUndefined();
    expect(custom.profile.videos?.size).toBe('800x600');
    expect(resolveModel(cfg, 'video', {}).profile.videos?.size).toBe('1280x720');
  });
});
describe('Python v1 configuration', () => {
  it('enforces a byte limit before accepting UTF-8 and disallows reserved output folders', async () => {
    const { config } = await sandbox();
    await writeFile(config, `\uFEFF${JSON.stringify(basic())}`);
    expect((await loadConfig(config)).default).toBe('studio');
    await writeFile(config, '中'.repeat(1500000));
    await expect(loadConfig(config)).rejects.toThrow(/size/);
    for (const output of ['tmp/con', 'NUL', 'a/LPT1', '..', '/root'])
      expect(() => parseConfig({ ...basic(), output })).toThrow();
  });
  it('rejects unsupported headers, routing modes and unsafe variables', () => {
    for (const change of [
      { headers: { Authorization: 'SECRET' } },
      { headers: { 'X-API-Version': 'one\r\ntwo' } },
      { headers: { Prefer: 'new' }, auth: { type: 'header', header: 'prefer' } },
    ]) {
      const cfg = basic();
      Object.assign(cfg.profiles.studio, change);
      expect(() => parseConfig(cfg)).toThrow();
    }
    for (const op of [
      { path: 'foo/{voice}' },
      { path: 'foo/{model}', model: '../path' },
      { duration_range: [1, 10] },
      { poll: { path: 'jobs/{id}', routing: 'bfl' } },
      { poll: { path: 'jobs?id={id}&admin=1' } },
    ]) {
      const cfg = basic();
      Object.assign(cfg.profiles.studio.images.generate, op);
      expect(() => parseConfig(cfg)).toThrow();
    }
  });
  it('reads original unmodified JSON and starts with a standard endpoint', () => {
    const cfg = parseConfig(profiles());
    expect(cfg.profiles.studio?.timeout).toBe(660);
    expect(cfg.output).toBe('art_source/images');
    expect(resolveModel(cfg, 'image', {}).name).toBe('studio');
    expect(resolveModel(cfg, 'image', { profile: 'queue' }).op.poll?.id).toBe('job.id');
    expect(resolveModel(cfg, 'edit', { profile: 'inline' }).op.body).toHaveProperty(
      'sources',
      '{{data_uris}}',
    );
    expect(parseConfig(starter('https://example.org/v1', 'model-1', 'work', 'none')).default).toBe('work');
    expect(schema()).toHaveProperty('properties.profiles');
    expect(() => configPath('relative.json')).toThrow(/absolute/);
    expect(() => configPath('//server/share')).toThrow();
  });
  it.each([
    'http://remote.example',
    'https://user:s@site',
    'ftp://site',
    'https://a.com/v1?token=s',
    'https://a.com/#secret',
    'https://a.com/../path',
    'http://10.1.2.3',
  ])('rejects invalid base %s', (base) => {
    const cfg = basic();
    cfg.profiles.studio.base_url = base;
    expect(() => parseConfig(cfg)).toThrow();
  });
  it.each(['//site/upload', '../x', '%2e%2e/path', 'http://bad.com', 'x?s=2', 'x#s', 'x\\name', ''])(
    'rejects unsafe route %s',
    (path) => {
      const cfg = basic();
      cfg.profiles.studio.images.generate.path = path;
      expect(() => parseConfig(cfg)).toThrow();
    },
  );
  it.each([
    { body: { '{{prompt}}': 'constant' } },
    { body: { p: '{{prompt}}', s: '{{images}}' } },
    { body: { p: '{{prompt}}', input: { api_key: 'PRIVATE' } } },
    { body: { p: '{{prompt}}', k: '{{PRIVATE}}' } },
    { poll: { path: 'jobs/{id}', ready: ['done'], failed: ['done'] } },
    { poll: { path: 'jobs/{id}', ready: [] } },
    { poll: { path: 'jobs/{id}', state: ' ' } },
    { poll: { path: 'jobs' } },
    { poll: { path: 'jobs/{id}', interval: 10 } },
    { poll: { path: 'jobs/{id}' }, result: { url: '', base64: '' } },
    { poll: { path: 'jobs/{id}', id: ' ' } },
  ])('validates templates before submission %#', (change) => {
    const cfg = basic();
    const p = cfg.profiles.studio;
    p.timeout = 10;
    Object.assign(p.images.generate, change);
    expect(() => parseConfig(cfg)).toThrow(/Invalid/);
    expect(() => parseConfig(cfg)).not.toThrow(/PRIVATE/);
  });
  it('catches omitted variables, wrong edit transport, secrets and unknown fields', () => {
    for (const [key, value] of Object.entries({
      header: 'Host',
      key_env: 'bad-key',
      password: 'PRIVATE',
    })) {
      const cfg = basic();
      cfg.profiles.studio.auth[key] = value;
      expect(() => parseConfig(cfg)).toThrow();
    }
    const cfg = basic();
    const img = cfg.profiles.studio.images;
    img.edit.transport = 'json';
    expect(() => parseConfig(cfg)).toThrow();
    img.edit.body = { msg: '{{prompt}}', mime: '{{image_mime}}' };
    expect(() => parseConfig(cfg)).toThrow();
    img.edit.body = { msg: '{{prompt}}', data: '{{images}}' };
    expect(() => parseConfig(cfg)).not.toThrow();
    img.response_format = 'omit';
    img.generate.body = { q: '{{prompt}}', fmt: '{{response_format}}' };
    expect(() => parseConfig(cfg)).toThrow(/response_format/);
  });
  it('routes only configured capability/model pairs', () => {
    const cfg = parseConfig(profiles());
    expect(() => resolveModel(cfg, 'video', {})).toThrow();
    expect(() => resolveModel(cfg, 'edit', { profile: 'queue' })).toThrow();
    expect(() => resolveModel(cfg, 'image', { profile: 'missing' })).toThrow();
    expect(() => resolveModel(cfg, 'image', { model: 'not-authorized' })).toThrow();
    expect(resolveModel(cfg, 'image', { model: 'your-queued-model' }).name).toBe('queue');
  });
});

describe('data only provider adapters', () => {
  it('validates every capability route in the complete console example', async () => {
    const cfg = parseConfig(read('multimedia'));
    const image = { data: Buffer.from('abc'), mime: 'image/png', extension: 'png' };
    for (const action of actions) {
      const target = resolveModel(cfg, action, {});
      expect(target.name).toBe(cfg.defaults[action]);
      const result = await prepare(
        target,
        { prompt: 'test', text: 'test' },
        acceptsImages(action) ? [image] : [],
      );
      expect(result.body.length).toBeGreaterThan(1);
    }
  });
  it('retains variable types and never interprets prompt contents', () => {
    const vars = { n: 3, prompt: '{{n}}', images: ['a', 'b'] };
    expect(render([{ q: 'ask {{prompt}}', n: '{{n}}' }, '{{images}}', true], vars)).toEqual([
      { q: 'ask {{n}}', n: 3 },
      ['a', 'b'],
      true,
    ]);
    expect(() => render('{{missing}}', vars)).toThrow();
  });
  it.each(imageEncodings)(
    'maps %s references without leaking helper variables or discarding files',
    async (image_encoding) => {
      const cfg = basic();
      cfg.profiles.studio.images = {
        response_format: 'omit',
        from_image: { path: 'transform', image_encoding },
      };
      const target = resolveModel(parseConfig(cfg), 'image_to_image', {});
      const first = { data: Buffer.from('abc'), mime: 'image/png', extension: 'png' };
      const second = { data: Buffer.from('def'), mime: 'image/jpeg', extension: 'jpg' };
      const array = image_encoding.endsWith('_array');
      const [a, b] = image_encoding.startsWith('data_uri')
        ? ['data:image/png;base64,YWJj', 'data:image/jpeg;base64,ZGVm']
        : ['YWJj', 'ZGVm'];
      const input = { prompt: 'new' };
      const request = await prepare(target, input, [first]);
      expect(JSON.parse(request.body.toString())).toEqual({
        prompt: 'new',
        model: 'your-image-model',
        n: 1,
        size: '1024x1024',
        ...(array ? { images: [a] } : { image: a }),
      });
      await expect(prepare(target, input, [])).rejects.toThrow(/requires/);
      target.op.image_field = 'sources';
      const multiple = prepare(target, input, [first, second]);
      if (!array) await expect(multiple).rejects.toThrow(/single/);
      else expect(JSON.parse((await multiple).body.toString()).sources).toEqual([a, b]);
    },
  );
  it('requires explicit compatible reference protocols and separate field names', () => {
    const cfg = basic();
    const images = cfg.profiles.studio.images;
    const simple = { path: 'transform', image_encoding: 'base64' };
    for (const op of [
      { path: 'ref' },
      { ...simple, max_input_images: 2 },
      { path: 'ref', transport: 'multipart', max_input_images: 5 },
      { path: 'ref', transport: 'multipart', body: { prompt: '{{prompt}}', image: 'oops' } },
      { path: 'ref', body: { text: '{{prompt}}' } },
      { path: 'ref', body: { text: '{{prompt}}', images: '{{images:inline_data}}' } },
      { path: 'ref', body: { text: '{{prompt}}', inputs: ['{{images:numbered}}'] } },
      { path: 'ref', body: { text: '{{prompt}}', inputs: ['ref:{{images:inline_data}}'] } },
      { path: 'ref', body: { text: '{{prompt}}', img: '{{images:numbered}}', img_2: 'fixed' } },
      { path: 'ref', body: { text: '{{prompt}}', prompt: '{{images:numbered}}' } },
      { ...simple, transport: 'multipart' },
      { ...simple, body: { prompt: '{{prompt}}', ref: '{{image}}' } },
      ...[
        'prompt',
        'size',
        'model',
        'width',
        'text',
        'constructor',
        '__proto__',
        'invalid name',
        'api_key',
      ].map((image_field) => ({ ...simple, image_field })),
      { ...simple, image_field: 'seed', params: { seed: { type: 'number' } } },
    ]) {
      images.from_image = op;
      expect(() => parseConfig(cfg)).toThrow();
    }
    delete images.from_image;
    images.generate = simple;
    expect(() => parseConfig(cfg)).toThrow(/image_encoding/);
  });
  it('maps JSON edits without leaking filenames or dropping images', async () => {
    const cfg = parseConfig(profiles());
    const model = resolveModel(cfg, 'edit', { profile: 'inline' });
    const image = { data: Buffer.from('abc'), mime: 'image/png', extension: 'png' };
    const request = await prepare(model, { prompt: 'hello' }, [image, image]);
    expect(JSON.parse(request.body.toString())).toEqual({
      instruction: 'hello',
      sources: Array(2).fill('data:image/png;base64,YWJj'),
    });
    model.op.body = { q: '{{prompt}}', image: '{{image}}' };
    await expect(prepare(model, { prompt: 'hello' }, [image, image])).rejects.toThrow(/single/);
  });
  it('pairs sparse arrays by original coordinates, keeps an alternate and invalid slots', () => {
    const map = { base64: 'groups.*.list.*.data', url: 'groups.*.list.*.url' };
    const input = {
      groups: [
        { list: [{ url: 'A', data: 'AA==' }, { data: 2 }, { url: 'B', data: false }] },
        { list: [null, { url: 'data:image/png;base64,AA==' }] },
      ],
    };
    expect(assets(input, map, 4)).toEqual([
      { position: '0.0', inline: 'AA==', url: 'A' },
      { position: '0.1' },
      { position: '0.2', url: 'B' },
      { position: '1.1', inline: 'data:image/png;base64,AA==' },
    ]);
    expect(() => assets(input, map, 3)).toThrow();
    expect(() => assets({}, map, 1)).toThrow();
    expect(
      assets({ x: [{ values: ['a', null, 'b'] }] }, { url: 'x.0.values', base64: '' }, 2).map(
        (a) => a.position,
      ),
    ).toEqual(['0', '2']);
  });
  it('only uses a bounded provider job ID and a nonblank state', () => {
    const poll = resolveModel(parseConfig(profiles()), 'image', { profile: 'queue' }).op.poll;
    if (!poll) throw Error('Missing poll config');
    for (const id of [true, {}, '/x', '..', 'https://x', 'x?token', ''])
      expect(() => jobId({ job: { id } }, poll)).toThrow();
    expect(jobId({ job: { id: 123 } }, poll)).toBe('123');
    for (const state of [undefined, ' ', 2, {}]) expect(() => stateOf({ job: { state } }, poll)).toThrow();
    expect(stateOf({ job: { state: 'done' } }, poll)).toBe('ready');
    expect(stateOf({ job: { state: 'error' } }, poll)).toBe('failed');
    expect(stateOf({ job: { state: 'waiting' } }, poll)).toBe('pending');
  });
});
