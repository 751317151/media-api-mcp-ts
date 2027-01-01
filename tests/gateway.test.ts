import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { loadConfig } from '../src/core/config.js';
import { listenLoopback } from '../src/core/loopback.js';
import type { Network } from '../src/core/transport.js';
import { Gateway } from '../src/gateway.js';
import { httpServer } from '../src/server.js';
import { provenance } from '../src/tasks/provenance.js';
import { TaskStore, taskPath } from '../src/tasks/store.js';
import { importedDraft, parseCurl } from '../web/curl.js';
import { saveDraft } from '../web/profile.js';
import { makePng, sandbox, wav } from './support.js';

const job = {
  path: 'jobs/{id}',
  interval: 1,
  progress: 'progress',
  cancel: { path: 'jobs/{id}/cancel', method: 'POST' },
};
const key = 'PRIVATE_TOKEN';
async function fixture() {
  const paths = await sandbox();
  const { root, config } = paths;
  const png = await makePng();
  const inline = png.toString('base64');
  const standard = { data: [{ b64_json: inline }] };
  const calls: { path?: string; method?: string; body: Buffer; headers: IncomingMessage['headers'] }[] = [];
  const responses: ((res: ServerResponse) => void)[] = [];
  const push = (...data: unknown[]) => {
    for (const item of data)
      responses.push((res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(item));
      });
  };
  const binary = (type: string, value: Buffer) =>
    responses.push((res) => {
      res.setHeader('Content-Type', type);
      res.end(value);
    });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const buf of req) chunks.push(buf);
    calls.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    const handler = responses.shift();
    if (handler) handler(res);
    else {
      res.statusCode = 500;
      res.end(key);
    }
  });
  const port = await listenLoopback(server);
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const base_url = `http://127.0.0.1:${port}/v1`;
  const auth = { type: 'header', key_env: 'LOCAL_TEST_KEY', header: 'X-Media-Key' };
  const cfg = {
    version: 2,
    default: 'studio',
    history_days: 30,
    profiles: {
      studio: {
        base_url,
        auth,
        model: 'simple',
        images: {
          max_count: 4,
          generate: { path: 'images', cost_usd: 0.03, models: ['extra'] },
          edit: { path: 'edit', transport: 'multipart' },
        },
      },
      queue: {
        base_url,
        auth,
        model: 'async',
        images: {
          max_count: 4,
          generate: {
            path: 'queue',
            poll: { ...job },
            result: { url: 'data.*.url', base64: 'data.*.b64_json' },
          },
        },
      },
      film: {
        base_url,
        auth,
        model: 'movie',
        videos: {
          duration: 5,
          durations: [5, 10],
          sizes: ['1280x720'],
          generate: {
            path: 'video',
            poll: { ...job, content_path: 'content/{id}' },
            params: { seed: { type: 'number', min: 1, max: 20, default: 1 } },
          },
          from_image: { path: 'animate', transport: 'multipart', poll: job },
        },
      },
      sound: {
        base_url,
        auth,
        model: 'voice',
        audio: {
          voice: 'example',
          speech: { path: 'tts', body: { message: '{{text}}', speaker: '{{voice}}', rate: '{{speed}}' } },
          generate: { path: 'sound' },
          music: { path: 'music', poll: job },
        },
      },
    },
  };
  const save = () => writeFile(config, JSON.stringify(cfg));
  await save();
  const ctx = { config, roots: [pathToFileURL(root).href] };
  const api = new Gateway();
  const call = (name: string, input: Record<string, unknown> = {}) => api.call(name, input, ctx);
  const generate = (opts: Record<string, unknown> = {}) =>
    call('media_generate_image', { prompt: 'PRIVATE_PROMPT', ...opts });
  return {
    ...paths,
    api,
    cfg,
    ctx,
    png,
    inline,
    standard,
    save,
    calls,
    responses,
    push,
    binary,
    call,
    generate,
  };
}
beforeEach(() => {
  vi.stubEnv('LOCAL_TEST_KEY', key);
  vi.stubEnv('MEDIA_API_TASK_KEY', randomBytes(32).toString('base64'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('runs the documented Mengma import via loopback with JSON and multipart, URL and Base64', async () => {
  const { cfg, config, ctx, png, push, standard, calls, root } = await fixture();
  const snippet = (await readFile('README.md', 'utf8')).match(
    /\x60{3}bash\r?\n(curl https:\/\/mengmaai\.pro\/[^\x60]+)/,
  )?.[1];
  expect(snippet).toBeDefined();
  const draft = importedDraft(parseCurl(snippet ?? ''), 'studio', true);
  draft.profile.base_url = cfg.profiles.studio.base_url;
  draft.profile.auth = { ...draft.profile.auth, key_env: 'LOCAL_TEST_KEY' };
  const document = saveDraft(null, draft);
  expect(JSON.stringify(document)).not.toMatch(/YOUR_KEY|示例/);
  await writeFile(config, JSON.stringify(document));
  const network: Network = {
    resolve: async () => ['1.1.1.1'],
    request: async (url, _address, headers) => {
      expect(url.href).toBe('https://media.example.test/result.png');
      expect(JSON.stringify(headers)).not.toContain(key);
      return {
        status: 200,
        headers: {},
        body: (async function* () {
          yield png;
        })(),
        close: () => {},
      };
    },
  };
  const api = new Gateway({ network });
  push({ data: [{ url: 'https://media.example.test/result.png' }] }, standard);
  const first = await api.call('media_generate_image', { prompt: 'original' }, ctx);
  expect(first.isError).toBe(false);
  const [asset] = (first.structuredContent?.media ?? []) as { asset_id: string }[];
  const second = await api.call(
    'media_generate_image',
    { prompt: 'variation', image: asset?.asset_id },
    ctx,
  );
  expect(second.isError).toBe(false);
  expect(calls).toHaveLength(2);
  for (const c of calls) {
    expect(c.path).toBe('/v1/images/generations');
    expect(c.headers.authorization).toBe(`Bearer ${key}`);
    expect(c.body.toString()).not.toContain('YOUR_KEY');
  }
  expect(JSON.parse(calls[0]?.body.toString() ?? '')).toEqual({
    model: 'gpt-image-2.6-flare',
    prompt: 'original',
    n: 1,
    size: '1024x1024',
  });
  const data = await new Response(new Uint8Array(calls[1]?.body ?? []), {
    headers: { 'Content-Type': calls[1]?.headers['content-type'] ?? '' },
  }).formData();
  expect(data.get('prompt')).toBe('variation');
  expect(Buffer.from(await (data.get('image') as File).arrayBuffer())).toEqual(png);
  expect(await readdir(join(root, 'art_source', 'images'))).toHaveLength(2);
});

describe('model-specific limits and routing', () => {
  it('uses the same per-model controls and price for discovery, validation, the wire and history', async () => {
    const { cfg, save, call, calls, generate, standard, push } = await fixture();
    Object.assign(cfg.profiles.studio.images.generate, {
      model_settings: [
        {
          model: 'extra',
          tags: ['illustration', '低价'],
          size: '512x512',
          sizes: ['512x512', '768x512'],
          max_count: 2,
          cost_usd: 0.01,
          prompt_max: 10,
          response_format: 'b64_json',
        },
      ],
    });
    await save();
    const list = await call('media_list_models', { capability: 'image', tag: '低价' });
    expect(list.structuredContent?.models).toEqual([
      expect.objectContaining({
        profile: 'studio',
        model: 'extra',
        size: '512x512',
        sizes: ['512x512', '768x512'],
        max_count: 2,
        prompt_max: 10,
        estimated_usd: 0.01,
        response_format: 'b64_json',
        tags: ['illustration', '低价'],
        configured: true,
        enabled: true,
      }),
    ]);
    const input = { model: 'extra', prompt: 'test' };
    const check = await call('media_validate_request', { tool: 'media_generate_image', arguments: input });
    expect(check.structuredContent).toMatchObject({
      valid: true,
      estimated_usd: 0.01,
      selection_reason: 'explicit_model',
      max_count: 2,
      prompt_max: 10,
    });
    for (const [args, field] of [
      [{ size: '1024x1024' }, 'size'],
      [{ n: 3 }, 'n'],
      [{ prompt: 'longer than ten' }, 'prompt'],
    ] as const) {
      expect((await generate({ ...input, ...args })).structuredContent).toMatchObject({
        submitted: false,
        error_field: field,
      });
    }
    expect(calls).toHaveLength(0);
    push(standard, standard);
    const made = await generate(input);
    expect(made.structuredContent).toMatchObject({
      model: 'extra',
      profile: 'studio',
      selection_reason: 'explicit_model',
      status: 'completed',
    });
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
      model: 'extra',
      response_format: 'b64_json',
      size: '512x512',
    });
    expect((await call('media_history')).structuredContent).toMatchObject({ estimated_usd: 0.01 });
    expect((await generate()).structuredContent).toMatchObject({
      model: 'simple',
      selection_reason: 'global_default',
    });
    expect(JSON.parse(String(calls[1]?.body))).toMatchObject({
      model: 'simple',
      size: '1024x1024',
      response_format: 'url',
    });
  });
  it('keeps a disabled default blocked without switching providers or breaking explicit choices', async () => {
    const { cfg, save, call, calls, generate, push, standard } = await fixture();
    Object.assign(cfg.profiles.studio.images.generate, {
      model_settings: [{ model: 'simple', enabled: false, size: '640x640', max_count: 1 }],
    });
    await save();
    expect((await call('media_status')).structuredContent).toMatchObject({
      profiles: { studio: { size: '640x640', max_count: 1, default_image_enabled: false } },
    });
    expect((await generate()).structuredContent).toMatchObject({ submitted: false, error_field: 'model' });
    expect((await generate({ model: 'simple' })).isError).toBe(true);
    const models = (await call('media_list_models', { profile: 'studio', capability: 'image' }))
      .structuredContent?.models;
    expect(models).toEqual([
      expect.objectContaining({ enabled: false, configured: true }),
      expect.objectContaining({ model: 'extra', enabled: true }),
    ]);
    expect(calls).toHaveLength(0);
    push(standard);
    expect((await generate({ profile: 'studio', model: 'extra' })).structuredContent).toMatchObject({
      status: 'completed',
      selection_reason: 'explicit_profile_model',
    });
    expect(calls).toHaveLength(1);
  });
  it('honors different reference counts and voices, including per-capability defaults', async () => {
    const { cfg, save, call, calls } = await fixture();
    Object.assign(cfg, { defaults: { speech: 'sound' } });
    Object.assign(cfg.profiles.sound.audio.speech, {
      model_settings: [{ model: 'voice', voice: 'alto', voices: ['alto', 'tenor'] }],
    });
    Object.assign(cfg.profiles.studio.images.edit, {
      model_settings: [{ model: 'simple', max_input_images: 1 }],
    });
    await save();
    const check = (tool: string, args: unknown) =>
      call('media_validate_request', { tool, arguments: args });
    expect((await check('media_generate_speech', { text: 'hi' })).structuredContent).toMatchObject({
      valid: true,
      selection_reason: 'capability_default',
    });
    expect(
      (await check('media_generate_speech', { text: 'hi', voice: 'other' })).structuredContent?.error_field,
    ).toBe('arguments.voice');
    expect(
      (await check('media_edit_image', { images: ['one.png', 'two.png'], prompt: 'hi' })).structuredContent
        ?.error_field,
    ).toBe('arguments.images');
    expect(
      (await check('media_generate_audio', { prompt: 'test' })).structuredContent?.selection_reason,
    ).toBe('only_match');
    expect(calls).toHaveLength(0);
  });
});

describe('offline discovery and paid-call preflight', () => {
  it('checks generation offline with real routing and no output, database or remote request', async () => {
    const { call, root, config, other, calls, png, cfg, save } = await fixture();
    const check = (tool: string, args: Record<string, unknown>) =>
      call('media_validate_request', { tool, arguments: args });
    const prompt = 'PRIVATE_PROMPT';
    const result = await check('media_generate_image', { prompt, n: 2 });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      valid: true,
      submitted: false,
      capability: 'image',
      profile: 'studio',
      model: 'simple',
      requested: 2,
      estimated_usd: 0.03,
      input_images: 0,
    });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|127\.0\.0\.1/);
    expect(result.structuredContent?.max_count).toBe(4);
    Object.assign(cfg.profiles.studio.images.generate, {
      body: { prompt: '{{prompt}}', model: '{{model}}' },
    });
    await save();
    expect((await check('media_generate_image', { prompt })).structuredContent?.max_count).toBe(1);
    expect((await check('media_generate_image', { prompt, n: 2 })).structuredContent).toMatchObject({
      valid: false,
      submitted: false,
      error_code: 'validation_failed',
    });
    expect((await call('media_list_assets')).structuredContent).toEqual({
      items: [],
      total: 0,
      next_offset: null,
      next_cursor: null,
    });
    expect(await readdir(root)).toEqual([]);
    await writeFile(join(root, 'ref.png'), png);
    const animation = await check('media_generate_video', { prompt, image: 'ref.png' });
    expect(animation.structuredContent).toMatchObject({
      valid: true,
      capability: 'image_video',
      profile: 'film',
      async: true,
      input_images: 1,
      input_bytes: png.length,
      transport: 'multipart',
      estimated_usd: null,
    });
    for (const args of [
      { duration: 2 },
      { project_dir: other },
      { image: '../ref.png' },
      { params: { seed: 22 } },
      { model: 'unknown' },
      { image: 'missing.png' },
      { n: 1 },
    ]) {
      const result = await check('media_generate_video', { prompt, ...args });
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.submitted).toBe(false);
    }
    expect((await check('media_cancel_task', {})).isError).toBe(true);
    expect((await check('media_validate_request', {})).isError).toBe(true);
    vi.stubEnv('LOCAL_TEST_KEY', undefined);
    expect((await check('media_generate_image', { prompt })).isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(await readdir(root)).toEqual(['ref.png']);
    await expect(readFile(taskPath(config))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('filters project assets by inclusive UTC dates before pagination, independent of modification time', async () => {
    const { root, call, png, calls } = await fixture();
    const output = join(root, 'art_source', 'images');
    await mkdir(output, { recursive: true });
    for (const timestamp of ['20240228235959', '20240229000000', '20240229235959', '20240301000000']) {
      await writeFile(join(output, `${timestamp}-12345678-abc-1.png`), png);
    }
    const list = (args: Record<string, unknown>) => call('media_list_assets', args);
    const leap = { date_from: '2024-02-29', date_to: '2024-02-29', kind: 'image', limit: 1 };
    expect((await list(leap)).structuredContent).toMatchObject({
      total: 2,
      next_offset: 1,
      items: [{ name: '20240229235959-12345678-abc-1.png' }],
    });
    expect((await list({ ...leap, offset: 1 })).structuredContent).toMatchObject({
      total: 2,
      next_offset: null,
      items: [{ name: '20240229000000-12345678-abc-1.png' }],
    });
    expect((await list({ date_from: '2024-03-01' })).structuredContent?.total).toBe(1);
    expect((await list({ date_to: '2024-02-29', query: '235959' })).structuredContent?.total).toBe(2);
    expect((await list({ date_from: '2023-02-29' })).structuredContent?.error_field).toBe('date_from');
    expect(
      (await list({ date_from: '2025-01-01', date_to: '2024-01-01' })).structuredContent?.error_field,
    ).toBe('date_to');
    expect(calls).toHaveLength(0);
  });
  it('lists published assets only, pages results, and checks project and file on every use', async () => {
    const { root, other, config, ctx, call, generate, push, standard, png, calls, api, cfg, save } =
      await fixture();
    Object.assign(cfg.profiles.studio.images, {
      from_image: { path: 'variations', transport: 'multipart' },
    });
    Object.assign(cfg, { output: 'out/pics', outputs: { video: 'out/pics', audio: 'out/pics' } });
    await save();
    const dir = join(root, 'out/pics');
    await mkdir(dir, { recursive: true });
    const name = '20250101200000-12345678-abc-1.wav';
    await writeFile(join(dir, name), wav());
    await writeFile(join(dir, 'private.png'), png);
    await mkdir(join(dir, '20250101200000-12345678-abc-2.png'));
    push(standard, standard);
    const result = await generate();
    const [item] = (result.structuredContent?.media ?? []) as {
      asset_id: string;
      relative_path: string;
      path: string;
    }[];
    if (!item) throw Error('no generated image');
    expect(item.relative_path).toMatch(/^out\/pics\//);
    const page = await call('media_list_assets', { limit: 1 });
    expect(page.structuredContent).toMatchObject({
      total: 2,
      next_offset: 1,
      items: [{ kind: 'image', asset_id: item.asset_id, relative_path: item.relative_path }],
    });
    expect(JSON.stringify(page)).not.toContain('private.png');
    const next = await call('media_list_assets', { offset: 1 });
    expect(next.structuredContent).toMatchObject({ next_offset: null, items: [{ kind: 'audio', name }] });
    const audio = ((next.structuredContent?.items ?? []) as { asset_id: string }[])[0];
    expect((await call('media_get_asset', { asset_id: audio?.asset_id })).structuredContent).toMatchObject({
      mime: 'audio/wav',
      duration_seconds: 0.05,
    });
    expect((await generate({ image: audio?.asset_id })).isError).toBe(true);
    expect(
      (await call('media_list_assets', { kind: 'audio', query: '20250101' })).structuredContent?.total,
    ).toBe(1);
    expect((await call('media_list_assets', { limit: 101 })).isError).toBe(true);
    const ref = { asset_id: item.asset_id };
    const details = await call('media_get_asset', ref);
    expect(details.structuredContent).toMatchObject({
      mime: 'image/png',
      width: 9,
      height: 8,
      bytes: png.length,
    });
    expect(details.content).toHaveLength(1);
    const preview = await call('media_get_asset', { ...ref, preview: true });
    expect(preview.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(preview.structuredContent).not.toHaveProperty('preview');
    const foreign = { ...ctx, roots: [pathToFileURL(other).href], config };
    await mkdir(join(other, 'out/pics'), { recursive: true });
    await writeFile(join(other, item.relative_path), png);
    expect((await api.call('media_get_asset', ref, foreign)).isError).toBe(true);
    expect((await call('media_get_asset', { asset_id: 'asset:image:123:../private.png' })).isError).toBe(
      true,
    );
    const args = { prompt: 'remix', images: [ref.asset_id] };
    expect(
      (await call('media_validate_request', { tool: 'media_generate_image', arguments: args }))
        .structuredContent,
    ).toMatchObject({ capability: 'image_to_image', input_images: 1 });
    expect((await generate(args)).isError).toBe(false);
    expect(calls[1]?.body.includes(png)).toBe(true);
    await unlink(item.path);
    expect((await call('media_get_asset', ref)).isError).toBe(true);
    expect((await generate(args)).isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('tracks ordered direct inputs and outputs without persisting external paths', async () => {
    const { root, cfg, config, save, generate, push, standard, call, png, calls } = await fixture();
    Object.assign(cfg.profiles.studio.images, {
      from_image: { path: 'variation', transport: 'multipart', max_input_images: 4 },
    });
    await save();
    push(standard, standard, standard);
    const make = async (args = {}) => {
      const result = await generate(args);
      expect(result.isError).toBe(false);
      const [item] = (result.structuredContent?.media ?? []) as {
        asset_id: string;
        path: string;
        relative_path: string;
      }[];
      if (!item) throw Error('Missing output');
      return item;
    };
    const a = await make(),
      b = await make();
    const privateName = 'PRIVATE_UPLOAD.png';
    await writeFile(join(root, privateName), png);
    const editPrompt = 'PRIVATE_REMIX\n参考图的色调';
    const output = await make({
      prompt: editPrompt,
      images: [b.asset_id, privateName, a.relative_path, b.asset_id],
    });
    const source = async (asset_id: string) =>
      (await call('media_get_asset', { asset_id })).structuredContent?.provenance;
    expect(await source(a.asset_id)).toMatchObject({ status: 'known', inputs: [], capability: 'image' });
    const info = await source(output.asset_id);
    expect(info).toMatchObject({
      status: 'known',
      profile: 'studio',
      model: 'simple',
      capability: 'image_to_image',
      inputs: [
        { asset_id: b.asset_id, position: 1 },
        { type: 'external', position: 2 },
        { asset_id: a.asset_id, position: 3 },
        { asset_id: b.asset_id, position: 4 },
      ],
    });
    expect(JSON.stringify(info)).not.toContain('PRIVATE_');
    expect((await readFile(taskPath(config))).toString()).not.toContain('PRIVATE_');
    const details = async (asset: string) =>
      provenance(config, root, await loadConfig(config), asset, true);
    expect(await details(a.asset_id)).toMatchObject({ prompt: 'PRIVATE_PROMPT' });
    expect(await details(output.asset_id)).toMatchObject({ prompt: editPrompt });
    const key = process.env.MEDIA_API_TASK_KEY;
    vi.stubEnv('MEDIA_API_TASK_KEY', randomBytes(32).toString('base64'));
    expect(await details(output.asset_id)).toEqual(info);
    vi.stubEnv('MEDIA_API_TASK_KEY', key);
    const history = async () => (await call('media_history')).structuredContent?.items;
    expect(JSON.stringify(await history())).not.toContain('PRIVATE_');
    expect(await history()).toMatchObject([
      { id: (info as { history_id: string }).history_id, assets: [{ asset_id: output.asset_id }] },
      { assets: [{ asset_id: b.asset_id }] },
      { assets: [{ asset_id: a.asset_id }] },
    ]);
    await unlink(a.path);
    await unlink(b.path);
    await writeFile(b.path, png);
    expect(await source(b.asset_id)).toEqual({ status: 'unknown' });
    expect(await details(b.asset_id)).toEqual({ status: 'unknown' });
    expect(await source(output.asset_id)).toMatchObject({
      inputs: [
        { type: 'unavailable' },
        { type: 'external' },
        { type: 'unavailable' },
        { type: 'unavailable' },
      ],
    });
    expect(await history()).toMatchObject([{ assets: [{}] }, { assets: [] }, { assets: [] }]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 86400000);
    try {
      expect(await source(output.asset_id)).toEqual({ status: 'unknown' });
      expect(await details(output.asset_id)).toEqual({ status: 'unknown' });
      expect(await history()).toEqual([]);
    } finally {
      clock.mockRestore();
    }
    cfg.history_days = 0;
    await save();
    expect(await source(output.asset_id)).toEqual({ status: 'unknown' });
    expect(await details(output.asset_id)).toEqual({ status: 'unknown' });
    const store = new TaskStore(config);
    try {
      store.pruneHistory(0);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM image_prompts').get()?.count).toBe(0);
    } finally {
      store.close();
    }
    expect(calls).toHaveLength(3);
  });
  it('hides history immediately when disabled and never creates a project database for reads', async () => {
    const { generate, call, save, cfg, push, standard } = await fixture();
    push(standard);
    await generate();
    expect((await call('media_history')).structuredContent?.total).toBe(1);
    cfg.history_days = 0;
    await save();
    expect((await call('media_history')).structuredContent).toEqual({
      total: 0,
      priced: 0,
      estimated_usd: 0,
      items: [],
    });
  });
  it('lists models and limits without network, secrets or writes', async () => {
    const { root, calls, call, config } = await fixture();
    const result = await call('media_status');
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      default: 'studio',
      profiles: {
        studio: { configured: true, operations: ['generate', 'edit'], size: '1024x1024', max_count: 4 },
      },
      receipts: [],
    });
    const list = await call('media_list_models', { capability: 'video' });
    expect(list.structuredContent?.models).toMatchObject([
      { profile: 'film', model: 'movie', capability: 'video', async: true, durations: [5, 10] },
    ]);
    expect(JSON.stringify([result, list])).not.toMatch(/PRIVATE_TOKEN|127\.0\.0\.1|X-Media-Key/);
    expect(calls).toHaveLength(0);
    expect(await readdir(root)).toEqual([]);
    await writeFile(config, '{"password":"PRIVATE"}');
    const bad = await call('media_status');
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad)).not.toContain('PRIVATE');
  });
  it('rejects invalid or unsupported input before submission, including bad project or missing key', async () => {
    const { calls, call, generate, other } = await fixture();
    for (const args of [
      { profile: 'no' },
      { n: 5 },
      { size: '8192x8192' },
      { prompt: ' ' },
      { project_dir: other },
      { model: 'typo' },
      { params: { arbitrary: true } },
      { api_key: 'PRIVATE_TOKEN' },
    ]) {
      const r = await generate(args);
      expect(r.isError).toBe(true);
      expect(r.structuredContent?.submitted).toBe(false);
    }
    for (const args of [{ duration: 2 }, { size: '512x512' }, { params: { seed: 21 } }])
      expect((await call('media_generate_video', { prompt: 'x', ...args })).isError).toBe(true);
    vi.stubEnv('LOCAL_TEST_KEY', undefined);
    const edit = await call('media_edit_image', { images: ['absent.png'], prompt: 'edit' });
    expect(edit.content[0]).toMatchObject({ text: expect.stringMatching(/key/i) });
    expect(calls).toHaveLength(0);
  });
});
describe('image-to-image generation', () => {
  it('uses the HTTP root, checks the input limit before reading, and keeps a two-output batch ordered', async () => {
    const { config, cfg, save, root, png, inline, calls, push } = await fixture();
    Object.assign(cfg.profiles.studio.images, {
      from_image: { path: 'i2i', image_encoding: 'base64_array', max_input_images: 2 },
    });
    await save();
    vi.stubEnv('MEDIA_API_CONFIG', config);
    const token = randomBytes(32).toString('hex');
    const server = await httpServer(root, 0, token);
    const client = new Client({ name: 'image-http', version: '1.0' });
    onTestFinished(async () => {
      await client.close();
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing server address');
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const tool = (await client.listTools()).tools.find((t) => t.name === 'media_generate_image');
    expect(tool?.inputSchema.properties).toMatchObject({
      image: { type: 'string' },
      images: { type: 'array' },
    });
    const invoke = (images: string[]) =>
      client.callTool({
        name: 'media_generate_image',
        arguments: { prompt: 'two variants', images, n: 2, preview: false },
      });
    const invalid = await invoke(['absent.png', 'absent.png', 'absent.png']);
    expect(invalid.structuredContent).toMatchObject({
      submitted: false,
      errors: [expect.stringMatching(/max_input_images/)],
    });
    expect(await readdir(root)).toEqual([]);
    expect(calls).toHaveLength(0);
    const other = await makePng(20);
    await writeFile(join(root, '原图.png'), png);
    await writeFile(join(root, 'colors.png'), other);
    push({ data: [{ b64_json: other.toString('base64') }, { b64_json: inline }] });
    const result = await invoke(['原图.png', 'colors.png']);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      submitted: true,
      status: 'completed',
      media: [{ width: 20 }, { width: 9 }],
    });
    const { files } = result.structuredContent as { files: string[] };
    expect(await Promise.all(files.map((path) => readFile(path)))).toEqual([other, png]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/v1/i2i');
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
      images: [inline, other.toString('base64')],
      n: 2,
    });
  });
  it('keeps references off text and edit routes and rejects unsafe or ambiguous uploads before POST', async () => {
    const { cfg, save, root, png, generate, call, calls } = await fixture();
    await writeFile(join(root, 'ref.png'), png);
    const reference = { image: 'ref.png' };
    expect((await generate(reference)).structuredContent).toMatchObject({
      submitted: false,
      errors: [expect.stringMatching(/images\.from_image/)],
    });
    Object.assign(cfg.profiles.studio.images, {
      from_image: { path: 'render', image_encoding: 'base64', model: 'reference' },
    });
    await save();
    const list = await call('media_list_models', { capability: 'image_to_image' });
    expect(list.structuredContent?.models).toMatchObject([
      { model: 'reference', profile: 'studio', max_input_images: 1, max_count: 4 },
    ]);
    for (const input of [
      { image: '' },
      { images: [] },
      { ...reference, images: ['ref.png'] },
      { images: Array(5).fill('ref.png') },
      { images: ['ref.png', 'ref.png'] },
      { image: '../ref.png' },
      { image: 'https://example.invalid/other.png' },
      { image: 'missing.png' },
      { ...reference, model: 'simple' },
      { ...reference, params: { strength: 0.7 } },
    ]) {
      const r = await generate(input);
      expect(r.isError).toBe(true);
      expect(r.structuredContent?.submitted).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });
  it('routes one or several originals separately from edit, anonymizes filenames and saves new images', async () => {
    const { root, cfg, save, png, calls, binary, generate, call } = await fixture();
    const extra = await makePng(10);
    await writeFile(join(root, '参考图.png'), png);
    await writeFile(join(root, 'palette.png'), extra);
    Object.assign(cfg.profiles.studio.images, {
      from_image: { path: 'variations', transport: 'multipart', model: 'reference' },
    });
    await save();
    for (const args of [{ image: '参考图.png' }, { images: ['palette.png', '参考图.png'] }]) {
      binary('image/png', extra);
      const done = await generate(args);
      expect(done.isError).toBe(false);
      expect(done.content[1]?.type).toBe('image');
      const file = ((done.structuredContent?.files ?? []) as string[])[0] ?? '';
      expect(file.startsWith(join(root, 'art_source', 'images'))).toBe(true);
      expect(await readFile(file)).toEqual(extra);
    }
    expect(await readFile(join(root, '参考图.png'))).toEqual(png);
    expect(calls.map((c) => c.path)).toEqual(['/v1/variations', '/v1/variations']);
    for (const { body } of calls) {
      expect(body.includes(png)).toBe(true);
      expect(body.toString()).toContain('reference');
      expect(body.toString()).not.toMatch(/palette|参考图|strength/);
    }
    expect(calls[0]?.body.toString()).toContain('name="image"');
    expect(calls[1]?.body.toString().split('name="image[]"')).toHaveLength(3);
    expect(calls[1]?.body.includes(extra)).toBe(true);
    const history = (await call('media_history')).structuredContent;
    expect(history).toMatchObject({
      total: 2,
      items: [{ action: 'image_to_image' }, { action: 'image_to_image' }],
    });
    expect(JSON.stringify(history)).not.toMatch(/palette|参考图|PRIVATE_PROMPT/);
  });
  it('uses its own default provider, JSON mapping and task receipt across a restart without reuploading', async () => {
    const { root, ctx, cfg, save, png, inline, calls, push, standard, generate, call } = await fixture();
    await writeFile(join(root, 'ref.png'), png);
    Object.assign(cfg.profiles.studio.images, { from_image: { path: 'other', transport: 'multipart' } });
    Object.assign(cfg.profiles.queue.images, {
      from_image: {
        path: 'new',
        poll: job,
        body: { text: '{{prompt}}', inputs: '{{data_uris}}', strength: '{{strength}}' },
        params: { strength: { type: 'number', min: 0, max: 1, default: 0.55 } },
      },
    });
    Object.assign(cfg, { defaults: { image_to_image: 'queue' } });
    await save();
    const args = { images: ['ref.png', 'ref.png'], wait: false };
    expect((await generate({ ...args, params: { strength: 1.2 } })).structuredContent?.submitted).toBe(
      false,
    );
    push({ id: 'ref-job' }, { status: 'completed', ...standard });
    const pending = await generate({ ...args, params: { strength: 0 } });
    expect(pending.structuredContent?.status).toBe('pending');
    expect(JSON.parse(String(calls[0]?.body))).toEqual({
      text: 'PRIVATE_PROMPT',
      inputs: Array(2).fill(`data:image/png;base64,${inline}`),
      strength: 0,
    });
    await writeFile(join(root, 'ref.png'), 'no longer an image');
    const done = await new Gateway().call(
      'media_get_task',
      { task_id: pending.structuredContent?.task_id },
      ctx,
    );
    expect(done.structuredContent?.status).toBe('completed');
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', '/v1/new'],
      ['GET', '/v1/jobs/ref-job'],
    ]);
    expect((await call('media_history')).structuredContent).toMatchObject({
      total: 1,
      items: [{ profile: 'queue', action: 'image_to_image', saved: 1 }],
    });
  });
});
describe('local duplicate protection', () => {
  it('sends a scoped idempotency key only on explicitly enabled submissions with request_id', async () => {
    const { generate, calls, call, push, cfg, save, standard, other, config } = await fixture();
    const request_id = 'PRIVATE_REQUEST_0002';
    const header = 'Idempotency-Key';
    Object.assign(cfg.profiles.queue.images.generate, { idempotency_header: header });
    await save();
    const args = { profile: 'queue', request_id, wait: false };
    push({ id: 'job01' }, { status: 'completed', ...standard }, standard, { id: 'job02' }, { id: 'job03' });
    const first = await generate(args);
    expect(first.isError).toBe(false);
    const task_id = first.structuredContent?.task_id;
    expect((await call('media_get_task', { task_id })).isError).toBe(false);
    expect((await generate({ request_id: 'no-header' })).isError).toBe(false);
    expect((await generate({ profile: 'queue', wait: false })).isError).toBe(false);
    expect(
      (
        await new Gateway().call(
          'media_generate_image',
          { ...args, prompt: 'same id' },
          { config, roots: [pathToFileURL(other).href] },
        )
      ).isError,
    ).toBe(false);
    expect(calls).toHaveLength(5);
    const keys = calls.map((c) => c.headers['idempotency-key']);
    expect(keys).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/),
      undefined,
      undefined,
      undefined,
      expect.any(String),
    ]);
    expect(keys[0]).not.toBe(keys[4]);
    expect(JSON.stringify([first, calls.map((c) => c.headers)])).not.toContain(request_id);
    expect(JSON.stringify(first)).not.toContain(keys[0]);
    Object.assign(cfg.profiles.queue.auth, { header: 'idempotency-key' });
    await save();
    expect((await generate(args)).isError).toBe(true);
    Object.assign(cfg.profiles.queue.images.generate, { idempotency_header: 'Authorization' });
    await save();
    expect((await generate({ request_id: 'bad-header' })).isError).toBe(true);
    expect(calls).toHaveLength(5);
  });
  it('reports actionable fields without echoing arbitrary argument keys or values', async () => {
    const { call, calls } = await fixture();
    for (const [args, field] of [
      [{ n: 9 }, 'n'],
      [{ request_id: 'short' }, 'request_id'],
      [{ images: ['a', false] }, 'images[1]'],
      [{ image: 'a', images: ['b'] }, 'images'],
      [{ size: 'bad' }, 'size'],
      [{ params: { PRIVATE_NAME: 'PRIVATE_VALUE' } }, 'params'],
      [{ prompt: '  ' }, 'prompt'],
      [{ PRIVATE_FIELD: 'PRIVATE_VALUE' }, undefined],
    ] as const) {
      const input = { prompt: 'PRIVATE_EXAMPLE', ...args };
      const direct = await call('media_generate_image', input);
      const checked = await call('media_validate_request', {
        tool: 'media_generate_image',
        arguments: input,
      });
      expect(direct.isError).toBe(true);
      expect(checked.isError).toBe(true);
      expect(direct.structuredContent?.error_field).toBe(field);
      expect(checked.structuredContent?.error_field).toBe(field ? `arguments.${field}` : 'arguments');
      expect(JSON.stringify([direct, checked])).not.toContain('PRIVATE_');
    }
    expect(calls).toHaveLength(0);
  });
  it('looks up a slow request before headers, without a new submission, budget reservation or upload', async () => {
    const { cfg, config, ctx, other, generate, save, standard, responses, calls, call } = await fixture();
    const request_id = 'PRIVATE_SLOW_REQUEST';
    Object.assign(cfg, { budget: { daily_usd: 0.03 } });
    await save();
    const lookup = async () =>
      (await new Gateway().call('media_status', { request_id }, ctx)).structuredContent;
    expect((await call('media_status')).structuredContent).not.toHaveProperty('submission');
    expect((await lookup())?.submission).toMatchObject({ phase: 'unknown' });
    const blocked = Promise.withResolvers<ServerResponse>();
    responses.push((res) => blocked.resolve(res));
    const pending = generate({ request_id });
    const res = await blocked.promise;
    try {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 91000);
      const active = await lookup();
      clock.mockRestore();
      expect(active).toMatchObject({
        submission: { phase: 'waiting', next_action: 'wait', receipts: [], assets: [] },
        budget: { daily_used_usd: 0.03 },
      });
      expect((active?.submission as { elapsed_ms: number } | undefined)?.elapsed_ms).toBeGreaterThanOrEqual(
        90000,
      );
      expect((await generate({ request_id })).structuredContent?.error_code).toBe('duplicate_request');
      expect(
        (
          await new Gateway().call(
            'media_status',
            { request_id },
            { config, roots: [pathToFileURL(other).href] },
          )
        ).structuredContent?.submission,
      ).toMatchObject({ phase: 'unknown' });
    } finally {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(standard));
      await pending;
    }
    const sent = (await pending).structuredContent;
    const result = (await lookup())?.submission;
    expect(result).toMatchObject({
      phase: 'completed',
      assets: [{ asset_id: (sent?.media as { asset_id: string }[] | undefined)?.[0]?.asset_id }],
      receipts: [],
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
    expect((await lookup())?.submission).toEqual(result);
    expect((await call('media_history')).structuredContent).toMatchObject({
      total: 1,
      estimated_usd: 0.03,
    });
    await unlink(String((sent?.files as string[] | undefined)?.[0]));
    expect((await lookup())?.submission).toMatchObject({
      phase: 'completed',
      assets: [],
      next_action: 'check_files',
    });
    expect(calls).toHaveLength(1);
  });
  it('distinguishes a pending receipt from an unknown response, and only recovers with GET', async () => {
    const { call, generate, push, standard, calls, responses } = await fixture();
    const request_id = 'track-async-001';
    const lookup = async () => (await call('media_status', { request_id })).structuredContent?.submission;
    push({ id: 'PRIVATE_JOB' }, { status: 'completed', ...standard });
    const pending = await generate({ request_id, profile: 'queue', wait: false });
    const task_id = pending.structuredContent?.task_id;
    expect(await lookup()).toMatchObject({
      phase: 'recoverable',
      next_action: 'check_receipts',
      receipts: [{ task_id, resume_with: 'media_get_task' }],
    });
    expect((await call('media_get_task', { task_id })).isError).toBe(false);
    expect(await lookup()).toMatchObject({
      phase: 'completed',
      receipts: [],
      assets: [{ relative_path: expect.any(String) }],
    });
    expect(
      (await generate({ request_id, profile: 'queue', wait: false })).structuredContent
        ?.original_submission_status,
    ).toBe('pending');
    responses.push((res) => res.writeHead(524).end());
    const lost = { request_id: 'track-lost-001' };
    await generate(lost);
    expect((await call('media_status', lost)).structuredContent?.submission).toMatchObject({
      phase: 'uncertain',
      next_action: 'check_provider_history',
    });
    const history = (await call('media_history')).structuredContent;
    expect(history).toMatchObject({
      items: [{ assets: [] }, { assets: [{ asset_id: expect.any(String) }] }],
    });
    const output = ((history?.items ?? []) as { assets: { asset_id: string }[] }[])[1]?.assets[0];
    expect(
      (await call('media_get_asset', { asset_id: output?.asset_id })).structuredContent?.provenance,
    ).toMatchObject({ status: 'known', model: 'async' });
    expect((await call('media_get_task', { task_id })).isError).toBe(true);
    expect(calls.map((r) => r.method)).toEqual(['POST', 'GET', 'POST']);
  });
  it('keeps a single reservation across processes and reports a lost owner without retrying', async () => {
    const { cfg, ctx, save, call, generate, responses, calls } = await fixture();
    Object.assign(cfg, { budget: { daily_usd: 0.03 } });
    await save();
    const request_id = 'owner-exit-001';
    const arrived = Promise.withResolvers<void>();
    responses.push(() => arrived.resolve());
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        "import { Gateway } from './src/gateway.ts'; await new Gateway().call('media_generate_image',JSON.parse(process.argv[1]),JSON.parse(process.argv[2]))",
        JSON.stringify({ prompt: 'PRIVATE_PROMPT', request_id }),
        JSON.stringify(ctx),
      ],
      { windowsHide: true, stdio: 'inherit' },
    );
    const exit = once(child, 'exit');
    try {
      await Promise.race([
        arrived.promise,
        exit.then(() => {
          throw Error('Child exited before dispatch');
        }),
      ]);
      expect((await call('media_status', { request_id })).structuredContent).toMatchObject({
        submission: { phase: 'waiting' },
      });
      expect((await generate({ request_id })).structuredContent?.error_code).toBe('duplicate_request');
    } finally {
      child.kill();
      await exit;
    }
    expect((await call('media_status', { request_id })).structuredContent).toMatchObject({
      submission: { phase: 'uncertain', next_action: 'check_provider_history' },
      budget: { daily_used_usd: 0.03 },
    });
    expect((await generate({ request_id })).structuredContent?.error_code).toBe('duplicate_request');
    expect(calls).toHaveLength(1);
  }, 30000);
  it('isolates a reused ID from retained history and supports old databases without run tables', async () => {
    const { config, call, generate, push, standard, calls } = await fixture();
    const request_id = 'reusable-001';
    const lookup = async () => (await call('media_status', { request_id })).structuredContent?.submission;
    push(standard, standard);
    await generate({ request_id });
    const first = await lookup();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86400000);
    try {
      expect(await lookup()).toMatchObject({ phase: 'unknown' });
      const second = await generate({ request_id });
      expect(second.isError).toBe(false);
      const current = await lookup();
      expect(current).not.toEqual(first);
      expect(current).toMatchObject({
        phase: 'completed',
        assets: [
          {
            asset_id: (second.structuredContent?.media as { asset_id: string }[] | undefined)?.[0]
              ?.asset_id,
          },
        ],
      });
      expect((await call('media_history')).structuredContent?.total).toBe(2);
    } finally {
      clock.mockRestore();
    }
    const store = new TaskStore(config);
    try {
      store.db.exec('DROP TABLE request_files; DROP TABLE request_receipts; DROP TABLE request_runs;');
    } finally {
      store.close();
    }
    expect(await lookup()).toMatchObject({ phase: 'unknown' });
    expect(calls).toHaveLength(2);
  });
  it.each(['DELETE FROM file_versions', 'DROP TABLE file_versions'])(
    'withholds links without verified versions after %s',
    async (sql) => {
      const { call, config, generate, push, standard } = await fixture();
      const request_id = 'old-version';
      push(standard);
      expect((await generate({ request_id })).isError).toBe(false);
      const store = new TaskStore(config);
      try {
        store.db.exec(sql);
      } finally {
        store.close();
      }
      expect((await call('media_history')).structuredContent?.items).toMatchObject([{ assets: [] }]);
      expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
        phase: 'completed',
        saved: 1,
        assets: [],
        next_action: 'check_files',
      });
    },
  );
  it('marks an expired POST uncertain and leaves attempted spend reserved', async () => {
    const { calls, call, generate, responses, cfg, save } = await fixture();
    Object.assign(cfg, { budget: { daily_usd: 0.03 } });
    await save();
    const timer = new AbortController();
    const original = AbortSignal.timeout;
    const spy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => (ms === 660000 ? timer.signal : original(ms)));
    const request_id = 'timeout-001';
    responses.push(() => timer.abort(new DOMException('Expired', 'TimeoutError')));
    try {
      expect((await generate({ request_id })).structuredContent).toMatchObject({
        submitted: true,
        error_code: 'submission_uncertain',
      });
      expect((await call('media_status', { request_id })).structuredContent).toMatchObject({
        submission: { phase: 'uncertain', receipts: [] },
        budget: { daily_used_usd: 0.03 },
      });
      expect(calls).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
  it('stops before dispatch on a tracking failure and reconciles the reservation', async () => {
    const { config, generate, calls, call, cfg, save } = await fixture();
    Object.assign(cfg, { budget: { daily_usd: 0.03 } });
    await save();
    const store = new TaskStore(config);
    try {
      store.db.exec(
        "CREATE TRIGGER fail_stage BEFORE UPDATE OF phase ON request_runs WHEN NEW.phase='waiting' BEGIN SELECT RAISE(ABORT,'write failure'); END;",
      );
    } finally {
      store.close();
    }
    const request_id = 'failed-stage';
    expect((await generate({ request_id })).structuredContent).toMatchObject({ submitted: false });
    expect((await call('media_status', { request_id })).structuredContent).toMatchObject({
      submission: { phase: 'not_submitted' },
      budget: { daily_used_usd: 0 },
    });
    expect(calls).toHaveLength(0);
  });
  it('claims once across gateways and restarts, blocks conflicts, and keeps inputs out of SQLite', async () => {
    const { ctx, config, other, call, generate, push, standard, calls, cfg, save } = await fixture();
    const request_id = 'PRIVATE_REQUEST_0001';
    const args = { prompt: 'PRIVATE_PROMPT', request_id };
    cfg.history_days = 0;
    await save();
    push(standard, standard, standard);
    const check = await call('media_validate_request', { tool: 'media_generate_image', arguments: args });
    expect(check.isError).toBe(false);
    const results = await Promise.all([
      generate(args),
      new Gateway().call('media_generate_image', args, ctx),
    ]);
    expect(results.filter((r) => r.structuredContent?.submitted)).toHaveLength(1);
    expect(results.find((r) => r.isError)?.structuredContent).toMatchObject({
      error_code: 'duplicate_request',
      submitted: false,
    });
    const repeat = await new Gateway().call('media_generate_image', { ...args, preview: false }, ctx);
    expect(repeat.structuredContent).toMatchObject({
      error_code: 'duplicate_request',
      original_submission_status: 'completed',
      submitted: false,
    });
    expect((await generate({ ...args, prompt: 'another' })).structuredContent?.error_code).toBe(
      'request_id_conflict',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.toString()).not.toContain(request_id);
    expect((await readFile(taskPath(config))).toString()).not.toMatch(/PRIVATE_/);
    expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
      phase: 'completed',
      assets: [],
    });
    const second = await new Gateway().call('media_generate_image', args, {
      config,
      roots: [pathToFileURL(other).href],
    });
    expect(second.isError).toBe(false);
    expect((await generate({ ...args, request_id: 'other_request_id' })).isError).toBe(false);
    expect(calls).toHaveLength(3);
  });
  it('does not reserve on local validation errors and detects changed multipart content', async () => {
    const { root, call, push, standard, png, calls } = await fixture();
    const args = { prompt: 'edit', request_id: 'edit-fixed', images: ['photo.png'] };
    const submit = () => call('media_edit_image', args);
    expect((await submit()).structuredContent?.error_code).toBe('local_check_failed');
    await writeFile(join(root, 'photo.png'), png);
    push(standard);
    expect((await submit()).isError).toBe(false);
    expect((await submit()).structuredContent?.error_code).toBe('duplicate_request');
    await writeFile(join(root, 'photo.png'), await makePng(22));
    expect((await submit()).structuredContent?.error_code).toBe('request_id_conflict');
    expect(calls).toHaveLength(1);
  });
  it('blocks uncertain repeats after a lost response and fails closed without storage', async () => {
    const { generate, calls, responses, config } = await fixture();
    const args = { request_id: 'interrupted-1' };
    responses.push((res) => res.destroy());
    expect((await generate(args)).structuredContent).toMatchObject({
      submitted: true,
      error_code: 'submission_uncertain',
    });
    expect((await generate(args)).structuredContent).toMatchObject({
      submitted: false,
      error_code: 'duplicate_request',
      original_submission_status: 'unconfirmed',
    });
    await unlink(taskPath(config));
    await mkdir(taskPath(config));
    expect((await generate({ request_id: 'storage-missing' })).structuredContent).toMatchObject({
      submitted: false,
      error_code: 'local_check_failed',
    });
    expect(calls).toHaveLength(1);
  });
});
describe('submission and delivery', () => {
  it('chains generated project paths through image variation and animation without conversion', async () => {
    const { root, call, generate, cfg, save, push, standard, calls, png } = await fixture();
    Object.assign(cfg.profiles.studio.images, {
      from_image: { path: 'variations', transport: 'multipart' },
    });
    await save();
    push(standard, standard, { id: 'animate-result' });
    const pathOf = (result: Awaited<ReturnType<typeof generate>>) => {
      expect(result.isError).toBe(false);
      const [item] = (result.structuredContent?.media ?? []) as { path: string; relative_path: string }[];
      expect(item?.relative_path).toMatch(/^art_source\/images\/[^/]+\.png$/);
      expect(item?.path).toBe(join(root, item?.relative_path ?? ''));
      expect(result.structuredContent?.files).toEqual([item?.path]);
      return item?.relative_path;
    };
    const original = pathOf(await generate());
    const variation = pathOf(await generate({ image: original }));
    expect(variation).not.toBe(original);
    const video = await call('media_generate_video', { prompt: 'animate', image: variation });
    expect(video.structuredContent?.status).toBe('pending');
    expect(calls.map((c) => c.path)).toEqual(['/v1/images', '/v1/variations', '/v1/animate']);
    expect(calls.slice(1).every((c) => c.body.includes(png))).toBe(true);
  });
  it('delivers out-of-order downloads with a bounded pool, then recovers all missing positions once', async () => {
    const { ctx, push, inline, png, call, calls, root } = await fixture();
    const urls = ['a', 'b', 'c'].map((k) => ({ url: `https://files.invalid/${k}` }));
    const active = new Set<string>();
    let peak = 0;
    // Hold /a until the other worker has closed /b and /c, regardless of disk speed.
    const othersClosed = Promise.withResolvers<void>();
    const closed: string[] = [];
    let recovering = false;
    const network: Network = {
      resolve: async () => ['1.1.1.1'],
      request: async (url) => {
        active.add(url.pathname);
        peak = Math.max(peak, active.size);
        if (url.pathname === '/a') await othersClosed.promise;
        return {
          status: recovering || url.pathname === '/a' ? 200 : 403,
          headers: {},
          body: (async function* () {
            yield png;
          })(),
          close: () => {
            active.delete(url.pathname);
            closed.push(url.pathname);
            if (closed.includes('/b') && closed.includes('/c')) othersClosed.resolve();
          },
        };
      },
    };
    push({ data: [urls[0], { b64_json: inline }, urls[1], urls[2]] });
    const api = new Gateway({ network });
    const request_id = 'four-images';
    const result = await api.call('media_generate_image', { prompt: 'batch', n: 4, request_id }, ctx);
    expect(peak).toBe(2);
    expect(closed).toEqual(['/b', '/c', '/a']);
    expect(result.structuredContent?.files).toEqual([
      expect.stringMatching(/-1.png$/),
      expect.stringMatching(/-2.png$/),
    ]);
    const receipts = result.structuredContent?.receipts as string[];
    expect(receipts).toHaveLength(2);
    const lookup = async () => (await call('media_status', { request_id })).structuredContent?.submission;
    expect(await lookup()).toMatchObject({ phase: 'recoverable', assets: [{}, {}], receipts: [{}, {}] });
    recovering = true;
    for (const [i, receipt] of receipts.entries()) {
      const recovered = await api.call('media_recover', { receipt }, ctx);
      expect(recovered.isError).toBe(false);
      expect(recovered.structuredContent?.media).toMatchObject([
        { relative_path: expect.stringMatching(/^art_source\/images\/[^/]+\.png$/) },
      ]);
      expect((await call('media_history')).structuredContent).toMatchObject({
        total: 1,
        items: [{ saved: i + 3, status: i ? 'completed' : 'partial' }],
      });
    }
    expect(await readdir(join(root, 'art_source/images'))).toHaveLength(4);
    expect(await lookup()).toMatchObject({ phase: 'completed', assets: [{}, {}, {}, {}], receipts: [] });
    expect(calls).toHaveLength(1);
  });
  it('generates the original, returns a preview and charges a single usage event', async () => {
    const { generate, call, calls, png, push, standard } = await fixture();
    push(standard);
    const result = await generate({ model: 'extra', size: '512x1024' });
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(2);
    expect(result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(result.structuredContent).toMatchObject({ errors: [], receipts: [], submitted: true });
    expect(
      (await readFile(String(((result.structuredContent?.files ?? []) as string[])[0]))).equals(png),
    ).toBe(true);
    expect(calls[0]?.headers['x-media-key']).toBe(key);
    expect(JSON.parse(String(calls[0]?.body))).toEqual({
      model: 'extra',
      prompt: 'PRIVATE_PROMPT',
      size: '512x1024',
      n: 1,
      response_format: 'url',
    });
    const history = await call('media_history');
    expect(history.structuredContent).toMatchObject({
      total: 1,
      priced: 1,
      estimated_usd: 0.03,
      items: [{ status: 'completed', saved: 1 }],
    });
    expect(JSON.stringify([history, result])).not.toMatch(/PRIVATE_TOKEN|PRIVATE_PROMPT/);
    expect(calls).toHaveLength(1);
  });
  it('sends multipart edits with anonymous filenames and receives original raw bytes', async () => {
    const { call, calls, root, binary, png } = await fixture();
    await writeFile(join(root, 'private-name.png'), png);
    binary('image/png', png);
    const r = await call('media_edit_image', {
      images: ['private-name.png', 'private-name.png'],
      prompt: 'edit',
      preview: false,
    });
    expect(r.isError).toBe(false);
    expect(r.content).toHaveLength(1);
    const data = String(calls[0]?.body);
    expect(data).not.toContain('private-name');
    expect(data.split('name="image[]"')).toHaveLength(3);
    expect(calls[0]?.body.includes(png)).toBe(true);
  });
  it('preserves good siblings and rejects extra results before saving', async () => {
    const { root, generate, push, inline } = await fixture();
    const data = [{ url: 2 }, { b64_json: inline }];
    push({ data }, { data });
    const bad = await generate();
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent?.files).toEqual([]);
    const partial = await generate({ n: 2 });
    expect(partial.isError).toBe(true);
    expect(partial.structuredContent?.files).toEqual([expect.stringMatching(/-2\.png$/)]);
    expect(await readdir(join(root, 'art_source/images'))).toHaveLength(1);
  });
  it('does not repeat a POST after ambiguous network failure, HTTP error or invalid data', async () => {
    const { generate, responses, calls } = await fixture();
    for (const callback of [
      (res: ServerResponse) => res.destroy(),
      (res: ServerResponse) => res.end('PRIVATE_TOKEN'),
      (res: ServerResponse) => res.writeHead(429).end('PRIVATE_TOKEN'),
    ]) {
      const before = calls.length;
      responses.push(callback);
      const r = await generate();
      expect(r.isError).toBe(true);
      expect(r.structuredContent?.submitted).toBe(true);
      expect(JSON.stringify(r)).not.toContain(key);
      expect(calls).toHaveLength(before + 1);
    }
  });
  it('streams speech, audio effects and async music to the right paths', async () => {
    const { call, calls, binary, push } = await fixture();
    binary('audio/wav', wav());
    push(
      { data: [{ b64_json: wav().toString('base64') }] },
      { id: 'music-1' },
      { status: 'completed', data: [{ url: `data:audio/wav;base64,${wav().toString('base64')}` }] },
    );
    const speech = await call('media_generate_speech', { text: 'hello', voice: 'other', speed: 1.1 });
    expect(speech.isError).toBe(false);
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ message: 'hello', speaker: 'other', rate: 1.1 });
    const effects = await call('media_generate_audio', { prompt: 'rain', duration: 4 });
    expect(effects.isError).toBe(false);
    const music = await call('media_generate_music', { prompt: 'original test' });
    expect(music.structuredContent).toHaveProperty('status', 'pending');
    const done = await call('media_get_task', { task_id: music.structuredContent?.task_id });
    expect(done.isError).toBe(false);
    for (const response of [speech, effects, done])
      expect(response.structuredContent?.media).toMatchObject([{ duration_seconds: 0.05 }]);
    for (const response of [speech, effects, done])
      expect(response.structuredContent?.files).toEqual([expect.stringMatching(/audio[\\/].+\.wav$/)]);
  });
});

describe('ordered workflows', () => {
  it('recovers incomplete inline output after a restart without cancelling or resubmitting the workflow', async () => {
    const { call, ctx, push, standard, calls } = await fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const args = {
      workflow_id: 'inline-pickup',
      steps: [{ tool: 'media_generate_image', arguments: { profile: 'queue', prompt: 'test' } }],
    };
    const plan = async () => (await call('media_plan_workflow', args)).structuredContent;
    const plan_id = (await plan())?.plan_id;
    const run = async (recover_only = true) =>
      (await new Gateway().call('media_run_workflow', { ...args, plan_id, recover_only }, ctx))
        .structuredContent;
    push(
      { id: 'inline' },
      { status: 'running', progress: 72 },
      { status: 'completed', data: [] },
      { status: 'completed', ...standard },
    );
    const task_id = (await run(false))?.task_id;
    clock.mockReturnValue(now + 1000);
    expect(await run()).toMatchObject({ task_id, progress: 72 });
    clock.mockReturnValue(now + 2000);
    const missing = await run();
    expect(missing).toMatchObject({
      status: 'failed',
      submitted: false,
      task_id,
      content_pending: true,
      next_action: 'resume_workflow',
    });
    expect(missing?.progress).toBeUndefined();
    expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
      { task_id, cancellable: false, content_pending: true, resume_with: 'media_run_workflow' },
    ]);
    expect((await call('media_cancel_task', { task_id })).isError).toBe(true);
    expect((await call('media_get_task', { task_id })).isError).toBe(true);
    expect(await plan()).toMatchObject({ task_id, content_pending: true, resume_status: 'pending' });
    expect(calls).toHaveLength(3);
    expect(await run()).toMatchObject({ status: 'completed', submitted: false });
    expect((await plan())?.content_pending).toBeUndefined();
    expect(calls.map((entry) => entry.method)).toEqual(['POST', 'GET', 'GET', 'GET']);
  });
  it('clears generation progress during pickup and never replays completed steps', async () => {
    const { call, ctx, push, responses, binary, calls } = await fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const args = {
      workflow_id: 'pickup-progress',
      steps: [{ tool: 'media_generate_video', arguments: { prompt: 'test' } }],
    };
    const plan = async () => (await call('media_plan_workflow', args)).structuredContent;
    const plan_id = (await plan())?.plan_id;
    const run = async (recover_only = true) =>
      (await new Gateway().call('media_run_workflow', { ...args, plan_id, recover_only }, ctx))
        .structuredContent;
    push({ id: 'progress' }, { status: 'running', progress: 36 }, { status: 'completed' });
    responses.push((r) => r.writeHead(202, { 'Retry-After': '9' }).end());
    binary(
      'video/mp4',
      Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d646174', 'hex'),
    );
    const task_id = (await run(false))?.task_id;
    clock.mockReturnValue(now + 1000);
    expect(await run()).toMatchObject({ progress: 36 });
    clock.mockReturnValue(now + 2000);
    const waiting = await run();
    expect(waiting?.progress).toBeUndefined();
    expect(waiting).toMatchObject({ task_id, content_pending: true, poll_after_seconds: 9 });
    expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
      { task_id, kind: 'poll', status: 'pending', progress: null, content_pending: true },
    ]);
    expect(await plan()).toMatchObject({ task_id, content_pending: true });
    expect((await plan())?.progress).toBeUndefined();
    clock.mockReturnValue(now + 10999);
    expect(await run()).toMatchObject({ task_id, poll_after_seconds: 1, content_pending: true });
    clock.mockReturnValue(now + 11000);
    for (const recover of [true, false, true]) {
      const result = await run(recover);
      expect(result).toMatchObject({ status: 'completed', submitted: false });
      expect(result?.content_pending).toBeUndefined();
    }
    expect(calls.map((c) => c.path)).toEqual([
      '/v1/video',
      '/v1/jobs/progress',
      '/v1/jobs/progress',
      '/v1/content/progress',
      '/v1/content/progress',
    ]);
  });
  it('recovers only the current job after restart and stops before a new upload or charge', async () => {
    const { cfg, save, config, calls, call, ctx, push, standard, png } = await fixture();
    cfg.profiles.studio.auth = { ...cfg.profiles.studio.auth, key_env: 'NEXT_STEP_KEY' };
    vi.stubEnv('NEXT_STEP_KEY', key);
    Object.assign(cfg.profiles.studio.images.edit, { cost_usd: 0.02 });
    await save();
    const args = {
      workflow_id: 'recover-only',
      steps: [
        { tool: 'media_generate_image', arguments: { prompt: 'first', profile: 'queue' } },
        { tool: 'media_edit_image', image_from: 1, arguments: { prompt: 'next', profile: 'studio' } },
      ],
    };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 3, 1));
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    const recover = () => new Gateway().call('media_run_workflow', { ...run, recover_only: true }, ctx);
    expect((await recover()).structuredContent).toMatchObject({
      status: 'paused',
      next_step: 1,
      submitted: false,
      steps: [],
    });
    expect(await readFile(taskPath(config)).catch(() => null)).toBeNull();
    expect(calls).toHaveLength(0);
    const approved = { ...run, allow_cross_profile: true };
    push(
      { id: 'job' },
      { status: 'running', progress: 32 },
      { status: 'completed', ...standard },
      standard,
    );
    const first = await call('media_run_workflow', approved);
    const task_id = first.structuredContent?.task_id;
    expect(first.structuredContent?.status).toBe('pending');
    vi.stubEnv('NEXT_STEP_KEY', undefined);
    const again = await call('media_plan_workflow', args);
    expect(again.structuredContent).toMatchObject({
      plan_id: run.plan_id,
      resume_status: 'pending',
      task_id,
      remaining_steps: 1,
      remaining_estimated_usd: 0.02,
      blocked_step: 2,
      submitted: false,
    });
    expect((await recover()).structuredContent).toMatchObject({ status: 'pending', poll_after_seconds: 1 });
    expect(calls).toHaveLength(1);
    clock.mockReturnValue(Date.UTC(2026, 3, 1) + 1000);
    expect((await recover()).structuredContent).toMatchObject({
      status: 'pending',
      progress: 32,
      submitted: false,
    });
    expect((await call('media_plan_workflow', args)).structuredContent).toMatchObject({
      task_id,
      progress: 32,
      poll_after_seconds: 1,
    });
    clock.mockReturnValue(Date.UTC(2026, 3, 1) + 2000);
    for (let i = 0; i < 2; i++) {
      const result = await recover();
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        status: 'paused',
        submitted: false,
        next_step: 2,
        next_action: 'review_remaining_steps',
        steps: [{ status: 'completed' }],
        remaining_steps: 1,
        remaining_estimated_usd: 0.02,
      });
      expect(result.structuredContent?.task_id).toBeUndefined();
      expect(result.structuredContent?.progress).toBeUndefined();
    }
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET']);
    vi.stubEnv('NEXT_STEP_KEY', key);
    expect((await call('media_run_workflow', run)).isError).toBe(true);
    expect((await call('media_run_workflow', approved)).structuredContent).toMatchObject({
      status: 'completed',
      remaining_steps: 0,
      remaining_estimated_usd: 0,
    });
    expect(calls[3]?.body.includes(png)).toBe(true);
    vi.stubEnv('NEXT_STEP_KEY', undefined);
    expect((await call('media_plan_workflow', args)).structuredContent?.resume_status).toBe('completed');
    expect((await recover()).structuredContent).toMatchObject({ status: 'completed', submitted: false });
    expect(calls).toHaveLength(4);
  });
  it('keeps the original plan accessible when another client exhausts the budget', async () => {
    const { call, cfg, save, calls, push, standard, generate } = await fixture();
    Object.assign(cfg, { budget: { daily_usd: 0.04 } });
    Object.assign(cfg.profiles.queue.images.generate, { cost_usd: 0.01 });
    await save();
    const args = {
      workflow_id: 'retrieve-flow',
      steps: [
        { tool: 'media_generate_image', arguments: { prompt: 'first', profile: 'queue' } },
        { tool: 'media_generate_image', arguments: { prompt: 'next' } },
      ],
    };
    const now = Date.UTC(2026, 1, 10, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    push({ id: 'existing' }, standard, { status: 'completed', ...standard }, standard);
    const queued = await call('media_run_workflow', run);
    expect(queued.structuredContent?.status).toBe('pending');
    expect((await generate()).isError).toBe(false);
    clock.mockReturnValue(now + 2000);
    const replanned = await call('media_plan_workflow', args);
    expect(replanned.isError).toBe(false);
    expect(replanned.structuredContent).toMatchObject({
      plan_id: run.plan_id,
      resume_status: 'pending',
      blocked_step: 2,
      task_id: queued.structuredContent?.task_id,
      error_code: 'budget_exceeded',
      remaining_estimated_usd: 0.03,
      estimated_usd: 0.04,
      submitted: false,
    });
    const result = await call('media_run_workflow', { ...run, recover_only: true });
    expect(result.structuredContent).toMatchObject({
      status: 'paused',
      submitted: false,
      budget: { daily_used_usd: 0.04 },
      steps: [{ status: 'completed' }],
    });
    expect((await call('media_plan_workflow', args)).structuredContent).toMatchObject({
      plan_id: run.plan_id,
      completed_steps: 1,
      blocked_step: 2,
      error_code: 'budget_exceeded',
    });
    expect((await call('media_run_workflow', run)).isError).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
    clock.mockReturnValue(now + 86400000);
    expect((await call('media_run_workflow', run)).structuredContent?.status).toBe('completed');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET', 'POST']);
  });
  it('plans offline, guards transfers and passes only prior image outputs without replay on restart', async () => {
    const { cfg, save, calls, call, ctx, push, standard, png } = await fixture();
    Object.assign(cfg.profiles.queue.images, {
      from_image: { path: 'edit', transport: 'multipart', cost_usd: 0.02 },
    });
    await save();
    const args = {
      workflow_id: 'test-flow-0001',
      steps: [
        { tool: 'media_generate_image', arguments: { prompt: 'PRIVATE_PROMPT' } },
        { tool: 'media_generate_image', arguments: { prompt: 'edit', profile: 'queue' }, image_from: 1 },
      ],
    };
    const plan = await call('media_plan_workflow', args);
    expect(plan.structuredContent).toMatchObject({
      estimated_usd: 0.05,
      cross_profile_steps: [2],
      submitted: false,
    });
    expect(JSON.stringify(plan)).not.toContain('PRIVATE_PROMPT');
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    expect((await call('media_run_workflow', run)).isError).toBe(true);
    expect(calls).toHaveLength(0);
    push(standard, standard);
    const approved = { ...run, allow_cross_profile: true };
    const done = await call('media_run_workflow', approved);
    expect(done.structuredContent).toMatchObject({
      status: 'completed',
      steps: [{ status: 'completed' }, { status: 'completed' }],
    });
    expect(calls[1]?.body.includes(png)).toBe(true);
    expect((await new Gateway().call('media_run_workflow', approved, ctx)).structuredContent).toMatchObject(
      { status: 'completed', submitted: false },
    );
    expect(calls).toHaveLength(2);
  });
  it('recovers a queued workflow via GET only before submitting remaining steps', async () => {
    const { cfg, save, calls, call, push, standard, root, config } = await fixture();
    Object.assign(cfg.profiles.queue.images.generate, { cost_usd: 0.01 });
    await save();
    const args = {
      workflow_id: 'flow-poll-0001',
      steps: [
        { tool: 'media_generate_image', arguments: { prompt: 'first', profile: 'queue' } },
        { tool: 'media_generate_image', arguments: { prompt: 'second' } },
      ],
    };
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    push({ id: 'existing' }, { status: 'completed', ...standard }, standard);
    const pending = await call('media_run_workflow', run);
    expect(pending.structuredContent).toMatchObject({ status: 'pending' });
    const task_id = pending.structuredContent?.task_id;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    const { runWorker } = await import('../src/tasks/worker.js');
    expect(await runWorker(root, config, new AbortController().signal, true)).toEqual({
      completed: 0,
      pending: 0,
      failed: 0,
    });
    expect((await call('media_list_tasks')).structuredContent).toMatchObject({
      items: [{ task_id, resume_with: 'media_run_workflow' }],
    });
    expect((await call('media_get_task', { task_id })).isError).toBe(true);
    run.steps[0] = { tool: 'media_generate_image', arguments: { profile: 'queue', prompt: 'first' } };
    expect((await call('media_run_workflow', run)).structuredContent).toMatchObject({
      status: 'completed',
    });
    clock.mockRestore();
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'POST']);
  });
  it('passes the generated image to video and handles audio, music and speech step schemas', async () => {
    const { call, calls, push, standard, png, binary } = await fixture();
    const args = {
      workflow_id: 'movie-flow',
      steps: [
        { tool: 'media_generate_speech', arguments: { text: 'hello', profile: 'sound' } },
        { tool: 'media_generate_audio', arguments: { prompt: 'rain', profile: 'sound' } },
        { tool: 'media_generate_image', arguments: { prompt: 'first' } },
        { tool: 'media_generate_video', arguments: { prompt: 'animate', profile: 'film' }, image_from: 3 },
        { tool: 'media_generate_music', arguments: { prompt: 'original', profile: 'sound' } },
      ],
    };
    const plan = await call('media_plan_workflow', args);
    expect(plan.structuredContent).toMatchObject({ status: 'planned', cross_profile_steps: [4] });
    binary('audio/wav', wav());
    binary('audio/wav', wav());
    push(standard, { id: 'movie' });
    const run = await call('media_run_workflow', {
      ...args,
      plan_id: plan.structuredContent?.plan_id,
      allow_cross_profile: true,
    });
    expect(run.structuredContent).toMatchObject({ status: 'pending' });
    expect(calls.map((c) => c.path)).toEqual(['/v1/tts', '/v1/sound', '/v1/images', '/v1/animate']);
    expect(calls[3]?.body.includes(png)).toBe(true);
  });
  it('checks an earlier image again after pausing before a later transfer', async () => {
    const { call, calls, root, push, standard, png } = await fixture();
    const args = {
      workflow_id: 'check-file',
      steps: [
        { tool: 'media_generate_image', arguments: { prompt: 'original' } },
        { tool: 'media_generate_image', arguments: { prompt: 'waiting', profile: 'queue' } },
        { tool: 'media_edit_image', arguments: { prompt: 'edit', profile: 'studio' }, image_from: 1 },
      ],
    };
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    push(standard, { id: 'job' }, { status: 'completed', ...standard }, standard);
    const pending = await call('media_run_workflow', run);
    expect(pending.structuredContent?.status).toBe('pending');
    const [first] = (pending.structuredContent?.steps ?? []) as { relative_path: string }[];
    if (!first) throw Error('Missing first step');
    const path = join(root, first.relative_path);
    await writeFile(path, await makePng(15));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    try {
      const failed = await call('media_run_workflow', run);
      expect(failed.structuredContent).toMatchObject({ status: 'failed', failed_step: 3 });
      expect(JSON.stringify(failed)).toContain('Previous image changed');
      expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
      await writeFile(path, png);
      expect((await call('media_run_workflow', run)).structuredContent?.status).toBe('completed');
      expect(calls).toHaveLength(4);
    } finally {
      clock.mockRestore();
    }
  });
  it('allows one concurrent run, isolates plans by project and recovers a receipt after a checkpoint interruption', async () => {
    const { call, config, other, ctx, calls, push, standard } = await fixture();
    const args = {
      workflow_id: 'concurrent-flow',
      steps: [{ tool: 'media_generate_image', arguments: { prompt: 'x', profile: 'queue' } }],
    };
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    const client = new Gateway();
    expect(
      (await client.call('media_run_workflow', run, { ...ctx, roots: [pathToFileURL(other).href] }))
        .isError,
    ).toBe(true);
    push({ id: 'existing' }, { status: 'completed', ...standard });
    const results = await Promise.all([
      call('media_run_workflow', run),
      client.call('media_run_workflow', run, ctx),
    ]);
    expect(results.some((r) => r.structuredContent?.status === 'pending')).toBe(true);
    expect(calls).toHaveLength(1);
    const store = new TaskStore(config);
    try {
      store.db.prepare('UPDATE flows SET checkpoint=?').run(JSON.stringify({ steps: [], uncertain: true }));
    } finally {
      store.close();
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    try {
      expect((await call('media_run_workflow', run)).structuredContent?.status).toBe('completed');
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    } finally {
      clock.mockRestore();
    }
  });
  it('permits explicit cancellation and stops the workflow without resubmitting', async () => {
    const { call, calls, push } = await fixture();
    const args = {
      workflow_id: 'cancel-flow',
      steps: [{ tool: 'media_generate_image', arguments: { prompt: 'x', profile: 'queue' } }],
    };
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    push({ id: 'existing' }, { status: 'cancelled' });
    const queued = await call('media_run_workflow', run);
    const task_id = queued.structuredContent?.task_id;
    expect((await call('media_recover', { receipt: task_id })).isError).toBe(true);
    expect((await call('media_cancel_task', { task_id })).isError).toBe(false);
    expect((await call('media_run_workflow', run)).structuredContent).toMatchObject({
      status: 'failed',
      next_action: 'check_provider_history',
    });
    expect(calls.map((c) => c.path)).toEqual(['/v1/queue', '/v1/jobs/existing/cancel']);
  });
  it('recovers a paid result after another client uses the remaining budget and waits for a new UTC day', async () => {
    const { call, cfg, save, calls, push, standard, generate } = await fixture();
    Object.assign(cfg, { budget: { daily_usd: 0.04 } });
    Object.assign(cfg.profiles.queue.images.generate, { cost_usd: 0.01 });
    await save();
    const args = {
      workflow_id: 'budget-flow',
      steps: [
        { tool: 'media_generate_image', arguments: { prompt: 'first', profile: 'queue' } },
        { tool: 'media_generate_image', arguments: { prompt: 'next' } },
      ],
    };
    const now = Date.UTC(2026, 1, 10, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const plan = await call('media_plan_workflow', args);
      const run = { ...args, plan_id: plan.structuredContent?.plan_id };
      push({ id: 'existing' }, standard, { status: 'completed', ...standard }, standard);
      expect((await call('media_run_workflow', run)).structuredContent?.status).toBe('pending');
      expect((await generate()).isError).toBe(false);
      clock.mockReturnValue(now + 2000);
      const blocked = await call('media_run_workflow', run);
      expect(blocked.structuredContent).toMatchObject({
        status: 'failed',
        error_code: 'budget_exceeded',
        failed_step: 2,
        steps: [{ status: 'completed' }],
      });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
      clock.mockReturnValue(now + 86400000);
      const done = await call('media_run_workflow', run);
      expect(done.structuredContent).toMatchObject({
        status: 'completed',
        budget: { daily_used_usd: 0.03, monthly_used_usd: 0.07 },
      });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET', 'POST']);
    } finally {
      clock.mockRestore();
    }
  });
  it('retrieves an outstanding result but checks the full remaining budget before the next POST', async () => {
    const { call, cfg, save, calls, push, standard, generate } = await fixture();
    Object.assign(cfg, { budget: { daily_usd: 0.07 } });
    Object.assign(cfg.profiles.queue.images.generate, { cost_usd: 0.01 });
    await save();
    const args = {
      workflow_id: 'three-step-budget',
      steps: [
        { tool: 'media_generate_image', arguments: { profile: 'queue', prompt: 'queued' } },
        { tool: 'media_generate_image', arguments: { prompt: 'second' } },
        { tool: 'media_generate_image', arguments: { prompt: 'third' } },
      ],
    };
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    push({ id: 'queued' }, standard, { status: 'completed', ...standard }, standard, standard);
    expect((await call('media_run_workflow', run)).structuredContent?.status).toBe('pending');
    expect((await generate()).isError).toBe(false);
    clock.mockReturnValue(now + 1000);
    expect((await call('media_plan_workflow', args)).structuredContent).toMatchObject({
      blocked_step: 3,
      remaining_steps: 2,
      remaining_estimated_usd: 0.06,
    });
    const blocked = await call('media_run_workflow', run);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
    expect(blocked.structuredContent).toMatchObject({
      status: 'failed',
      submitted: false,
      steps: [{ status: 'completed' }],
      failed_step: 3,
      remaining_steps: 2,
      remaining_estimated_usd: 0.06,
      error_code: 'budget_exceeded',
      next_action: 'check_budget',
      budget: { daily_used_usd: 0.04 },
    });
    clock.mockReturnValue(now + 86400000);
    expect((await call('media_run_workflow', run)).structuredContent).toMatchObject({
      status: 'completed',
      budget: { daily_used_usd: 0.06 },
    });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET', 'POST', 'POST']);
  });
  it('rechecks remaining costs atomically if another client spends during a synchronous step', async () => {
    const { call, ctx, cfg, save, responses, calls, push, standard } = await fixture();
    Object.assign(cfg, { budget: { daily_usd: 0.09, per_request_usd: 0.03 } });
    await save();
    const args = {
      workflow_id: 'concurrent-budget',
      steps: ['one', 'two', 'three'].map((prompt) => ({
        tool: 'media_generate_image',
        arguments: { prompt },
      })),
    };
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    const gate = Promise.withResolvers<ServerResponse>();
    responses.push((res) => gate.resolve(res));
    push(standard, standard, standard);
    const active = call('media_run_workflow', run);
    const first = await Promise.race([
      gate.promise,
      active.then(() => {
        throw Error('First step failed before reaching the mock');
      }),
    ]);
    try {
      const other = await new Gateway().call('media_generate_image', { prompt: 'separate' }, ctx);
      expect(other.isError).toBe(false);
    } finally {
      first.setHeader('Content-Type', 'application/json');
      first.end(JSON.stringify(standard));
      await active;
    }
    expect(calls).toHaveLength(2);
    expect((await active).structuredContent).toMatchObject({
      error_code: 'budget_exceeded',
      submitted: true,
      steps: [{ status: 'completed' }],
      remaining_steps: 2,
      budget: { daily_used_usd: 0.06 },
    });
    clock.mockReturnValue(now + 86400000);
    expect((await call('media_run_workflow', run)).structuredContent).toMatchObject({
      status: 'completed',
      budget: { daily_used_usd: 0.06, monthly_used_usd: 0.12 },
    });
    expect(calls.map((c) => JSON.parse(String(c.body)).prompt)).toEqual([
      'one',
      'separate',
      'two',
      'three',
    ]);
  });
  it('stops after terminal poll failure and never retries a paid step', async () => {
    const { call, calls, push } = await fixture();
    const args = {
      workflow_id: 'failed-flow',
      steps: [{ tool: 'media_generate_image', arguments: { profile: 'queue', prompt: 'x' } }],
    };
    const plan = await call('media_plan_workflow', args);
    expect(plan.structuredContent).toMatchObject({ estimated_usd: null, unpriced_steps: 1 });
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    push({ id: 'job' }, { status: 'failed' });
    expect((await call('media_run_workflow', run)).structuredContent?.status).toBe('pending');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    try {
      for (let i = 0; i < 2; i++) {
        const result = await call('media_run_workflow', run);
        expect(result.structuredContent).toMatchObject({
          status: 'failed',
          failed_step: 1,
          next_action: 'check_provider_history',
        });
        expect(result.structuredContent?.task_id).toBeUndefined();
      }
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    } finally {
      clock.mockRestore();
    }
  });
  it('rejects invalid, over-budget or stale plans before the first POST and blocks uncertain repeats', async () => {
    const { cfg, save, calls, call, responses } = await fixture();
    const step = { tool: 'media_generate_image', arguments: { prompt: 'ok' } };
    const args = { workflow_id: 'flow-check-01', steps: [step, step] };
    const plan = await call('media_plan_workflow', args);
    const run = { ...args, plan_id: plan.structuredContent?.plan_id };
    for (const invalid of [
      { ...step, image_from: 2 },
      { ...step, arguments: { prompt: 'x', project_dir: 'other' } },
      { tool: 'media_cancel_task', arguments: {} },
    ]) {
      expect((await call('media_plan_workflow', { ...args, steps: [step, invalid] })).isError).toBe(true);
    }
    Object.assign(cfg, { budget: { daily_usd: 0.05 } });
    await save();
    expect((await call('media_plan_workflow', args)).isError).toBe(true);
    Object.assign(cfg, { budget: { daily_usd: 0.1 } });
    await save();
    expect((await call('media_run_workflow', run)).isError).toBe(true);
    expect(calls).toHaveLength(0);
    const updated = {
      ...args,
      plan_id: (await call('media_plan_workflow', args)).structuredContent?.plan_id,
    };
    responses.push((res) => res.writeHead(524).end());
    expect((await call('media_run_workflow', updated)).isError).toBe(true);
    expect((await call('media_run_workflow', updated)).isError).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
describe('long tasks', () => {
  it('uses the packaged Mengma same-path preset for JSON and ordered multipart references', async () => {
    const { cfg, config, root, call, generate, calls, push, standard, png } = await fixture();
    const preset = JSON.parse(await readFile('examples/mengma.json', 'utf8'));
    preset.profiles.mengma.base_url = cfg.profiles.studio.base_url;
    preset.profiles.mengma.auth.key_env = 'LOCAL_TEST_KEY';
    await writeFile(config, JSON.stringify(preset));
    await writeFile(join(root, 'one.png'), png);
    await writeFile(join(root, 'two.png'), await makePng(11));
    push(standard, standard);
    expect((await generate()).isError).toBe(false);
    expect(
      (await call('media_generate_image', { images: ['one.png', 'two.png'], prompt: 'mock' })).isError,
    ).toBe(false);
    expect(calls.map((c) => c.path)).toEqual(['/v1/images/generations', '/v1/images/generations']);
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
      model: 'gpt-image-2.6-flare',
      response_format: 'url',
    });
    expect(calls[1]?.headers.authorization).toBe(`Bearer ${key}`);
    expect(String(calls[1]?.body).match(/name="image\[\]"/g)).toHaveLength(2);
  });

  it('resumes only due receipts in the worker and never resubmits', async () => {
    const { runWorker } = await import('../src/tasks/worker.js');
    const { generate, push, standard, config, root, calls, call } = await fixture();
    push({ id: 'job' }, { status: 'completed', ...standard });
    const task = await generate({ profile: 'queue', wait: false });
    expect(task.isError).toBe(false);
    const signal = new AbortController().signal;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 500);
    expect(await runWorker(root, config, signal, true)).toEqual({ completed: 0, pending: 0, failed: 0 });
    clock.mockReturnValue(now + 2000);
    expect(await runWorker(root, config, signal, true)).toEqual({ completed: 1, pending: 0, failed: 0 });
    expect((await call('media_list_tasks')).structuredContent?.total).toBe(0);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
  });
  it('uses the configured worker slots and lets a fast job finish beside a slow one', async () => {
    const { runWorker } = await import('../src/tasks/worker.js');
    const { cfg, save, generate, responses, push, standard, config, root, calls } = await fixture();
    Object.assign(cfg, { max_concurrency: 2 });
    await save();
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    push({ id: 'a' }, { id: 'b' }, { id: 'c' });
    for (let i = 0; i < 3; i++) await generate({ profile: 'queue', wait: false });
    clock.mockReturnValue(now + 1000);
    const held: ServerResponse[] = [];
    const finish = (res: ServerResponse) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', ...standard }));
    };
    responses.push(
      (res) => held.push(res),
      (res) => held.push(res),
      finish,
    );
    const controller = new AbortController();
    const running = runWorker(root, config, controller.signal, true);
    try {
      await vi.waitFor(() => expect(held).toHaveLength(2), { timeout: 2500 });
      expect(calls).toHaveLength(5);
      finish(held[1] as ServerResponse);
      await vi.waitFor(() => expect(calls).toHaveLength(6), { timeout: 2500 });
      finish(held[0] as ServerResponse);
      expect(await running).toEqual({ completed: 3, pending: 0, failed: 0 });
      expect(
        calls
          .slice(3)
          .map((c) => c.path)
          .sort(),
      ).toEqual(['/v1/jobs/a', '/v1/jobs/b', '/v1/jobs/c']);
    } finally {
      controller.abort();
      await running;
    }
  });
  it('uses one slot for the earliest expiry first and isolates a failed poll from the next job', async () => {
    const { runWorker } = await import('../src/tasks/worker.js');
    const { cfg, save, generate, push, responses, config, root, calls, standard, call } = await fixture();
    Object.assign(cfg, { max_concurrency: 1 });
    Object.assign(cfg.profiles.queue, { task_ttl: 60 });
    await save();
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    push({ id: 'old' }, { id: 'middle' }, { id: 'new' });
    await generate({ profile: 'queue', wait: false });
    clock.mockReturnValue(now + 54000);
    const failed = await generate({ profile: 'queue', wait: false });
    clock.mockReturnValue(now + 55000);
    await generate({ profile: 'queue', wait: false });
    clock.mockReturnValue(now + 58000);
    responses.push(
      (res) => {
        clock.mockReturnValue(now + 61000);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'completed', ...standard }));
      },
      (res) => res.writeHead(403).end(),
    );
    push({ status: 'running', progress: 42 }, { status: 'completed', ...standard });
    const once = () => runWorker(root, config, new AbortController().signal, true);
    expect(await once()).toEqual({ completed: 1, failed: 1, pending: 1 });
    expect(calls.slice(3).map((c) => c.path)).toEqual(['/v1/jobs/old', '/v1/jobs/middle', '/v1/jobs/new']);
    expect((await call('media_list_tasks')).structuredContent).toMatchObject({
      items: [{ progress: 42 }, { task_id: failed.structuredContent?.task_id }],
    });
    expect(await once()).toEqual({ completed: 1, failed: 0, pending: 0 });
    expect(calls.at(-1)?.path).toBe('/v1/jobs/middle');
  });
  it('respects a newer poll time saved by another client while waiting for a worker slot', async () => {
    const { runWorker } = await import('../src/tasks/worker.js');
    const { cfg, save, generate, push, responses, config, root, calls, standard, call } = await fixture();
    Object.assign(cfg, { max_concurrency: 1 });
    await save();
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    push({ id: 'first' }, { id: 'second' });
    await generate({ profile: 'queue', wait: false });
    clock.mockReturnValue(now + 1000);
    const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
    clock.mockReturnValue(now + 2000);
    const gate = Promise.withResolvers<ServerResponse>();
    responses.push((res) => gate.resolve(res));
    push({ status: 'running', progress: 42 }, { status: 'completed', ...standard });
    const once = () => runWorker(root, config, new AbortController().signal, true);
    const active = once();
    const first = await Promise.race([
      gate.promise,
      active.then(() => {
        throw Error('Worker stopped before reaching the mock');
      }),
    ]);
    try {
      expect((await call('media_get_task', { task_id })).structuredContent?.progress).toBe(42);
    } finally {
      first.setHeader('Content-Type', 'application/json');
      first.end(JSON.stringify({ status: 'completed', ...standard }));
      await active;
    }
    expect(calls.map((c) => c.path)).toEqual([
      '/v1/queue',
      '/v1/queue',
      '/v1/jobs/first',
      '/v1/jobs/second',
    ]);
    expect((await call('media_list_tasks')).structuredContent).toMatchObject({
      items: [{ task_id, next_poll_at: now + 3000, progress: 42 }],
    });
    clock.mockReturnValue(now + 3000);
    expect(await once()).toEqual({ completed: 1, failed: 0, pending: 0 });
    expect(calls.at(-1)?.path).toBe('/v1/jobs/second');
  });
  it('discovers new jobs while another worker request is open and releases it on shutdown', async () => {
    const { runWorker } = await import('../src/tasks/worker.js');
    const { generate, responses, push, config, root, calls, call } = await fixture();
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    push({ id: 'slow' });
    const slow = await generate({ profile: 'queue', wait: false });
    const task_id = slow.structuredContent?.task_id;
    clock.mockReturnValue(now + 1000);
    const controller = new AbortController();
    responses.push(() => {});
    const running = runWorker(root, config, controller.signal);
    try {
      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 2500 });
      push({ id: 'new' }, { status: 'running', progress: 42 });
      await generate({ profile: 'queue', wait: false });
      clock.mockReturnValue(now + 2000);
      await vi.waitFor(
        async () => {
          expect((await call('media_list_tasks')).structuredContent).toMatchObject({
            items: [
              { progress: 42, status: 'pending' },
              { task_id, status: 'in_use' },
            ],
          });
        },
        { timeout: 3500 },
      );
    } finally {
      controller.abort();
      await running;
    }
    expect(await running).toEqual({ completed: 0, pending: 1, failed: 0 });
    expect((await call('media_list_tasks', { status: 'in_use' })).structuredContent?.total).toBe(0);
    expect(calls.map((c) => c.path)).toEqual(['/v1/queue', '/v1/jobs/slow', '/v1/queue', '/v1/jobs/new']);
  });
  it('checks per-request and duration limits, and never counts unknown prices as zero', async () => {
    const { cfg, save, call, generate, calls, push, standard } = await fixture();
    Object.assign(cfg, { budget: { max_duration_seconds: 4, per_request_usd: 0.02 } });
    await save();
    expect((await call('media_generate_video', { prompt: 'test' })).structuredContent?.error_field).toBe(
      'duration',
    );
    expect((await generate()).structuredContent?.error_code).toBe('budget_exceeded');
    expect((await generate({ profile: 'queue' })).structuredContent?.error_code).toBe('price_unknown');
    cfg.profiles.studio.images.generate.cost_usd = 0;
    await save();
    push(standard);
    expect((await generate()).isError).toBe(false);
    expect(calls).toHaveLength(1);
  });
  it('reports shared budget usage without workspace or provider calls', async () => {
    const { cfg, save, call, generate, push, standard, calls } = await fixture();
    expect((await call('media_usage')).structuredContent).toEqual({
      budget: null,
      daily_used_usd: 0,
      monthly_used_usd: 0,
      daily_remaining_usd: null,
      monthly_remaining_usd: null,
      profiles: {},
      daily: expect.any(Array),
    });
    const daily = (await call('media_usage')).structuredContent?.daily as unknown[];
    expect(daily).toHaveLength(7);
    Object.assign(cfg, { budget: { daily_usd: 0.05, monthly_usd: 1 } });
    await save();
    push(standard);
    await generate();
    const usage = await call('media_usage');
    expect(usage.isError).toBe(false);
    expect(usage.structuredContent).toMatchObject({
      budget: { daily_usd: 0.05, monthly_usd: 1 },
      daily_used_usd: 0.03,
      monthly_used_usd: 0.03,
      daily_remaining_usd: 0.02,
      monthly_remaining_usd: 0.97,
      profiles: { studio: { daily_used_usd: 0.03, monthly_used_usd: 0.03 } },
    });
    const status = await call('media_status');
    expect(status.structuredContent).toMatchObject({
      budget: { daily_usd: 0.05, monthly_usd: 1, profiles: usage.structuredContent?.profiles },
      profiles: { studio: { configured: true } },
    });
    expect(status.structuredContent?.budget).not.toHaveProperty('daily');
    expect(calls).toHaveLength(1);
  });
  it('quotes model overrides, explicit unknowns and shared balances without reserving', async () => {
    const { cfg, save, call, generate, push, standard, calls } = await fixture();
    const pre = (model: string) =>
      call('media_validate_request', {
        tool: 'media_generate_image',
        arguments: { model, prompt: 'check' },
      });
    Object.assign(cfg.profiles.studio.images.generate, {
      model_settings: [{ model: 'extra', cost_usd: 0 }],
    });
    Object.assign(cfg, { budget: { daily_usd: 0.03, monthly_usd: 1 } });
    await save();
    expect((await pre('extra')).structuredContent).toMatchObject({
      valid: true,
      estimated_usd: 0,
      price_source: 'model',
    });
    expect((await pre('simple')).structuredContent).toMatchObject({
      valid: true,
      price_source: 'operation',
      budget: { daily_remaining_usd: 0.03, monthly_remaining_usd: 1 },
    });
    expect(calls).toHaveLength(0);
    push(standard, standard, standard);
    await generate();
    expect((await pre('simple')).structuredContent).toMatchObject({
      valid: false,
      error_code: 'budget_exceeded',
      estimated_usd: 0.03,
      budget: { daily_remaining_usd: 0, monthly_remaining_usd: 0.97 },
    });
    expect((await generate()).structuredContent?.error_code).toBe('budget_exceeded');
    expect((await generate({ model: 'extra' })).isError).toBe(false);
    Object.assign(cfg.profiles.studio.images.generate, {
      model_settings: [{ model: 'extra', cost_usd: null }],
    });
    await save();
    expect((await pre('extra')).structuredContent).toMatchObject({
      valid: false,
      error_code: 'price_unknown',
      price_source: 'model',
      estimated_usd: null,
    });
    Object.assign(cfg, { budget: { max_count: 1 } });
    await save();
    expect((await pre('extra')).structuredContent).toMatchObject({ valid: true, estimated_usd: null });
    await generate({ model: 'extra' });
    expect((await call('media_history')).structuredContent).toMatchObject({
      total: 3,
      priced: 2,
      unpriced: 1,
      estimated_usd: 0.03,
      items: [
        { estimated_usd: null, price_source: 'model' },
        { estimated_usd: 0, price_source: 'model' },
        { estimated_usd: 0.03, price_source: 'operation' },
      ],
    });
    expect(calls).toHaveLength(3);
  });
  it('counts attempted POSTs across UTC day boundaries until the next month, preserving duplicate errors', async () => {
    const { cfg, save, call, generate, push, standard, calls } = await fixture();
    Object.assign(cfg, { budget: { monthly_usd: 0.03, daily_usd: 0.03 } });
    await save();
    push(standard, standard);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 30, 23, 59));
    const args = { request_id: 'month-test-id' };
    expect((await generate(args)).isError).toBe(false);
    expect((await generate(args)).structuredContent?.error_code).toBe('duplicate_request');
    now.mockReturnValue(Date.UTC(2026, 0, 31));
    expect((await call('media_status')).structuredContent?.budget).toMatchObject({
      daily_used_usd: 0,
      monthly_used_usd: 0.03,
    });
    expect((await generate()).structuredContent?.error_code).toBe('budget_exceeded');
    now.mockReturnValue(Date.UTC(2026, 1, 1));
    expect((await generate()).isError).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('persists tags per project and filters before pagination without uploading', async () => {
    const { call, calls, generate, push, standard, other, ctx, api } = await fixture();
    const list = (args = {}) => call('media_list_assets', args);
    expect((await list({ tag: '封面' })).structuredContent?.total).toBe(0);
    push(standard, standard);
    const id = async () =>
      ((await generate()).structuredContent?.media as { asset_id: string }[] | undefined)?.[0]?.asset_id;
    const asset_id = await id();
    await id();
    const set = (tags: string[]) => call('media_set_asset_tags', { asset_id, tags });
    expect((await set(['封面', ' draft ', '封面'])).structuredContent).toMatchObject({
      tags: ['封面', 'draft'],
    });
    expect(
      (await new Gateway().call('media_get_asset', { asset_id }, ctx)).structuredContent?.tags,
    ).toEqual(['封面', 'draft']);
    expect((await list({ tag: '封面', kind: 'image', limit: 1 })).structuredContent).toMatchObject({
      total: 1,
      items: [{ asset_id, tags: ['封面', 'draft'] }],
    });
    expect((await list({ tag: '封' })).structuredContent?.total).toBe(0);
    expect((await set(['bad\nkey'])).isError).toBe(true);
    expect(
      (
        await api.call(
          'media_set_asset_tags',
          { asset_id, tags: [] },
          { ...ctx, roots: [pathToFileURL(other).href] },
        )
      ).isError,
    ).toBe(true);
    expect((await set([])).isError).toBe(false);
    expect((await list({ tag: '封面' })).structuredContent?.total).toBe(0);
    expect(calls).toHaveLength(2);
  });
  it('lists scoped recoverable tasks offline and persists polling progress across clients', async () => {
    const { cfg, save, generate, push, standard, calls, call, other, ctx } = await fixture();
    cfg.history_days = 0;
    await save();
    const list = (args = {}) => call('media_list_tasks', args);
    expect((await list()).structuredContent).toMatchObject({ total: 0, items: [], next_offset: null });
    push(
      { id: 'PRIVATE_JOB' },
      { state: 'processing', status: 'processing', progress: 43 },
      { status: 'completed', ...standard },
    );
    const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
    const first = (await list({ status: 'pending' })).structuredContent;
    expect(first).toMatchObject({
      total: 1,
      items: [{ task_id, status: 'pending', kind: 'poll', next_poll_at: expect.any(Number) }],
    });
    expect(JSON.stringify(first)).not.toContain('PRIVATE');
    expect((await list({ status: 'in_use' })).structuredContent?.total).toBe(0);
    expect(
      (await new Gateway().call('media_list_tasks', {}, { ...ctx, roots: [pathToFileURL(other).href] }))
        .structuredContent?.total,
    ).toBe(0);
    expect(calls).toHaveLength(1);
    await call('media_get_task', { task_id });
    expect((await new Gateway().call('media_list_tasks', {}, ctx)).structuredContent).toMatchObject({
      items: [{ task_id, progress: 43 }],
    });
    expect(calls).toHaveLength(2);
    await call('media_get_task', { task_id });
    expect((await list()).structuredContent?.total).toBe(0);
  });
  it('enforces shared budgets even with history disabled, preserves rejected request IDs and checks unknown prices', async () => {
    const { cfg, save, generate, push, standard, calls, call, ctx } = await fixture();
    cfg.history_days = 0;
    Object.assign(cfg, { budget: { daily_usd: 0.03, monthly_usd: 0.06, max_count: 1 } });
    await save();
    const check = (args = {}) =>
      call('media_validate_request', {
        tool: 'media_generate_image',
        arguments: { prompt: 'ok', ...args },
      });
    expect((await check({ profile: 'queue' })).isError).toBe(true);
    expect((await check({ n: 2 })).isError).toBe(true);
    expect((await check()).isError).toBe(false);
    push(standard, standard);
    const second = () =>
      new Gateway().call('media_generate_image', { prompt: 'ok', request_id: 'reserved-second' }, ctx);
    const both = await Promise.all([generate({ request_id: 'reserved-first' }), second()]);
    expect(both.filter((r) => !r.isError)).toHaveLength(1);
    expect(both.find((r) => r.isError)?.structuredContent).toMatchObject({
      error_code: 'budget_exceeded',
      submitted: false,
    });
    expect((await check()).isError).toBe(true);
    expect(calls).toHaveLength(1);
    Object.assign(cfg, { budget: { daily_usd: 0.06, monthly_usd: 0.06 } });
    await save();
    expect((await (both[0]?.isError ? generate({ request_id: 'reserved-first' }) : second())).isError).toBe(
      false,
    );
    expect(calls).toHaveLength(2);
  });
  it('limits active generations by profile across gateways, and releases after an uncertain POST', async () => {
    const { cfg, save, generate, responses, push, standard, calls, ctx } = await fixture();
    Object.assign(cfg.profiles.studio, { max_concurrency: 1 });
    Object.assign(cfg, { budget: { daily_usd: 0.06 } });
    await save();
    const gate = Promise.withResolvers<ServerResponse>();
    responses.push((r) => gate.resolve(r));
    const first = generate();
    const response = await Promise.race([
      gate.promise,
      first.then(() => {
        throw Error('request rejected before mock');
      }),
    ]);
    try {
      const other = await new Gateway().call('media_generate_image', { prompt: 'ok' }, ctx);
      expect(other.structuredContent).toMatchObject({ submitted: false, error_code: 'profile_busy' });
    } finally {
      response.writeHead(524).end();
      await first;
    }
    push(standard);
    expect((await generate()).isError).toBe(false);
    expect((await generate()).structuredContent?.error_code).toBe('budget_exceeded');
    expect(calls).toHaveLength(2);
  }, 10000);

  it('retries transient GETs only, with a bounded budget and recoverable receipts', async () => {
    const { generate, call, calls, responses, push, standard } = await fixture();
    push({ id: 'retry-job' });
    const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
    const unavailable = (r: ServerResponse) => r.writeHead(503).end('PRIVATE');
    responses.push(unavailable, unavailable, unavailable);
    const result = await call('media_get_task', { task_id });
    expect(result.structuredContent).toMatchObject({ error_code: 'recoverable', receipts: [task_id] });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'GET']);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    responses.push((r) => r.writeHead(429, { 'Retry-After': '60' }).end());
    const limited = await call('media_get_task', { task_id });
    expect(limited.isError).toBe(true);
    expect(limited.structuredContent).toMatchObject({ retry_after_seconds: 60, submitted: false });
    expect(calls).toHaveLength(5);
    clock.mockReturnValue(now + 60000);
    responses.push(
      (r) => r.destroy(),
      (r) => r.writeHead(502).end(),
    );
    push({ status: 'completed', ...standard });
    expect((await call('media_get_task', { task_id })).isError).toBe(false);
    expect(calls.slice(1).every((c) => c.method === 'GET')).toBe(true);
    expect(calls).toHaveLength(8);
  });
  it('persists a short poll delay before sleeping, even if the caller disconnects', async () => {
    const { api, ctx, call, generate, push, responses, calls, standard } = await fixture();
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    push({ id: 'short-wait' });
    const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
    clock.mockReturnValue(now + 1000);
    responses.push((res) => res.writeHead(429, { 'Retry-After': '4' }).end());
    const controller = new AbortController();
    const polling = api.call('media_get_task', { task_id }, { ...ctx, signal: controller.signal });
    try {
      await vi.waitFor(async () => {
        expect((await call('media_list_tasks')).structuredContent).toMatchObject({
          items: [{ status: 'in_use', next_poll_at: now + 5000 }],
        });
      });
    } finally {
      controller.abort();
      await polling;
    }
    expect((await polling).structuredContent).toMatchObject({ retry_after_seconds: 4 });
    const resume = () => new Gateway().call('media_get_task', { task_id }, ctx);
    clock.mockReturnValue(now + 4000);
    expect((await resume()).structuredContent).toMatchObject({ status: 'pending', poll_after_seconds: 1 });
    expect(calls).toHaveLength(2);
    clock.mockReturnValue(now + 5000);
    push({ status: 'completed', ...standard });
    expect((await resume()).structuredContent?.status).toBe('completed');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET']);
  });
  it('keeps a short download delay if interrupted before the first retry', async () => {
    const { ctx, push, png, calls } = await fixture();
    const now = Date.UTC(2026, 3, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const controller = new AbortController();
    const network: Network = {
      resolve: async () => ['1.1.1.1'],
      request: vi
        .fn()
        .mockResolvedValueOnce({
          status: 503,
          headers: { 'retry-after': '3' },
          close: () => controller.abort(),
        })
        .mockResolvedValueOnce({ status: 200, headers: {}, body: [png], close: vi.fn() }),
    };
    push({ data: [{ url: 'https://media.example/image.png' }] });
    const result = await new Gateway({ network }).call(
      'media_generate_image',
      { prompt: 'download' },
      { ...ctx, signal: controller.signal },
    );
    expect(result.structuredContent).toMatchObject({ retry_after_seconds: 3, submitted: true });
    const task_id = (result.structuredContent?.receipts as string[] | undefined)?.[0];
    expect(task_id).toBeTypeOf('string');
    const resume = () => new Gateway({ network }).call('media_get_task', { task_id }, ctx);
    expect((await resume()).structuredContent).toMatchObject({ status: 'pending', poll_after_seconds: 3 });
    expect(network.request).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 3000);
    expect((await resume()).structuredContent?.status).toBe('completed');
    expect(network.request).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
  });
  it('keeps Retry-After across worker restarts without delaying other receipts', async () => {
    const { runWorker } = await import('../src/tasks/worker.js');
    const { generate, call, calls, responses, push, standard, root, config } = await fixture();
    const now = Date.UTC(2026, 2, 9, 8);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const once = () => runWorker(root, config, new AbortController().signal, true);
    push({ id: 'slow' });
    const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
    const due = now + 61000;
    clock.mockReturnValue(now + 1000);
    responses.push((r) => r.writeHead(503, { 'Retry-After': new Date(due).toUTCString() }).end());
    expect(await once()).toEqual({ failed: 1, completed: 0, pending: 0 });
    expect((await call('media_list_tasks')).structuredContent).toMatchObject({
      items: [{ task_id, next_poll_at: due }],
    });
    push({ id: 'fast' }, { status: 'completed', ...standard }, { status: 'completed', ...standard });
    await generate({ profile: 'queue', wait: false });
    clock.mockReturnValue(now + 21000);
    expect(await once()).toEqual({ failed: 0, completed: 1, pending: 0 });
    expect((await call('media_get_task', { task_id })).structuredContent).toMatchObject({
      status: 'pending',
      poll_after_seconds: 40,
      submitted: false,
    });
    expect(calls.map((c) => c.path)).toEqual(['/v1/queue', '/v1/jobs/slow', '/v1/queue', '/v1/jobs/fast']);
    clock.mockReturnValue(due);
    expect(await once()).toEqual({ failed: 0, completed: 1, pending: 0 });
    expect(calls.at(-1)?.path).toBe('/v1/jobs/slow');
  });
  it('honors a workflow download delay after switching from a polling receipt', async () => {
    const { call, calls, push, ctx, png } = await fixture();
    const now = Date.UTC(2026, 2, 9, 8);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const network: Network = {
      resolve: async () => ['1.1.1.1'],
      request: vi
        .fn()
        .mockResolvedValueOnce({ status: 429, headers: { 'retry-after': '90' }, close: vi.fn() })
        .mockResolvedValueOnce({ status: 200, headers: {}, body: [png], close: vi.fn() }),
    };
    const args = {
      workflow_id: 'download-delay',
      steps: [{ tool: 'media_generate_image', arguments: { profile: 'queue', prompt: 'x' } }],
    };
    const plan_id = (await call('media_plan_workflow', args)).structuredContent?.plan_id;
    const resume = (recover_only: boolean) =>
      new Gateway({ network }).call('media_run_workflow', { ...args, plan_id, recover_only }, ctx);
    push({ id: 'slow' }, { status: 'completed', data: [{ url: 'https://cdn.invalid/img' }] });
    const old = (await resume(false)).structuredContent?.task_id;
    clock.mockReturnValue(now + 1000);
    const limited = await resume(true);
    expect(limited.structuredContent).toMatchObject({ submitted: false, poll_after_seconds: 90 });
    const task_id = limited.structuredContent?.task_id;
    expect(task_id).not.toBe(old);
    expect((await call('media_list_tasks')).structuredContent).toMatchObject({
      items: [{ task_id, status: 'download', next_poll_at: now + 91000 }],
    });
    clock.mockReturnValue(now + 90000);
    expect((await resume(true)).structuredContent).toMatchObject({
      status: 'pending',
      poll_after_seconds: 1,
    });
    expect(network.request).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 91000);
    expect((await resume(true)).structuredContent).toMatchObject({ status: 'completed', submitted: false });
    expect(network.request).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
  });
  it('discards unexpected binary job responses before returning a recovery error', async () => {
    const { root, generate, call, push, binary, png } = await fixture();
    binary('image/png', png);
    expect((await generate({ profile: 'queue', wait: false })).isError).toBe(true);
    push({ id: 'test' });
    binary('image/png', png);
    const start = await generate({ profile: 'queue', wait: false });
    const task_id = start.structuredContent?.task_id;
    const status = await call('media_get_task', { task_id });
    expect(status.isError).toBe(true);
    expect(status.structuredContent?.receipts).toEqual([task_id]);
    expect(await readdir(join(root, 'art_source/images'))).toEqual([]);
  });
  it('shares concurrency limits with recovery calls and removes aborted waiters', async () => {
    const { api, ctx, generate, cfg, save, push, standard, responses, calls } = await fixture();
    Object.assign(cfg, { max_concurrency: 1 });
    await save();
    push({ id: 'queued' });
    const start = await generate({ profile: 'queue', wait: false });
    const task_id = start.structuredContent?.task_id;
    const block = Promise.withResolvers<ServerResponse>();
    responses.push((res) => block.resolve(res));
    const paid = generate();
    const held = await block.promise;
    push({ status: 'completed', ...standard });
    const abort = new AbortController();
    const queued = api.call('media_generate_image', { prompt: 'skip' }, { ...ctx, signal: abort.signal });
    const resume = api.call('media_get_task', { task_id }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    abort.abort();
    const count = calls.length;
    held.end(JSON.stringify(standard));
    expect((await queued).structuredContent).toMatchObject({ submitted: false, status: 'failed' });
    expect((await paid).isError).toBe(false);
    expect((await resume).isError).toBe(false);
    expect(count).toBe(2);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
  });
  it('survives restarts, respects workspace binding, polls once and fetches authenticated video content', async () => {
    const { call, ctx, other, push, binary, calls } = await fixture();
    push({ id: 'PRIVATE_JOB' }, { status: 'running', progress: 45 }, { status: 'completed' });
    const video = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d646174', 'hex');
    binary('video/mp4', video);
    const start = await call('media_generate_video', { prompt: 'demo', params: { seed: 3 } });
    expect(start.isError).toBe(false);
    expect(start.structuredContent).toMatchObject({ status: 'pending', submitted: true, files: [] });
    expect(JSON.stringify(start)).not.toContain('PRIVATE_JOB');
    expect(calls.length).toBe(1);
    const input = { task_id: start.structuredContent?.task_id };
    const otherCtx = { ...ctx, roots: [pathToFileURL(other).href] };
    const second = new Gateway();
    expect((await second.call('media_get_task', input, otherCtx)).isError).toBe(true);
    expect(calls.length).toBe(1);
    const pending = await second.call('media_get_task', input, ctx);
    expect(pending.structuredContent).toMatchObject({ status: 'pending', submitted: false, progress: 45 });
    const done = await second.call('media_get_task', input, ctx);
    expect(done.isError).toBe(false);
    expect(done.structuredContent?.files).toEqual([expect.stringMatching(/videos[\\/].+\.mp4$/)]);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'GET']);
    expect(calls[3]?.headers['x-media-key']).toBe(key);
    expect((await call('media_status')).structuredContent?.receipts).toEqual([]);
    expect((await call('media_get_task', input)).isError).toBe(true);
  });
  describe('provider lifecycle', () => {
    it('drops obsolete polling schedules when pickup fails without a retry deadline', async () => {
      const { cfg, save, call, push, responses, calls } = await fixture();
      cfg.profiles.film.videos.generate.poll.interval = 30;
      await save();
      push({ id: 'stale' }, { status: 'running', progress: 65 }, { status: 'completed' });
      responses.push((r) => r.writeHead(404).end());
      const request_id = 'stale-progress';
      const task_id = (await call('media_generate_video', { prompt: 'test', request_id })).structuredContent
        ?.task_id;
      expect((await call('media_get_task', { task_id })).structuredContent?.progress).toBe(65);
      expect((await call('media_get_task', { task_id })).isError).toBe(true);
      expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
        phase: 'recoverable',
        receipts: [{ task_id, progress: null, next_poll_at: null, content_pending: true }],
      });
      expect(calls).toHaveLength(4);
    });
    it('resumes directly at the provider deadline after interrupting a short inline pickup wait', async () => {
      const { call, ctx, push, responses, calls, binary } = await fixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      push({ id: 'inline' });
      responses.push((r) => r.writeHead(200, { 'Retry-After': '4' }).end('{"status":"completed"}'));
      binary(
        'video/mp4',
        Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d646174', 'hex'),
      );
      const task_id = (await call('media_generate_video', { prompt: 'inline' })).structuredContent?.task_id;
      const controller = new AbortController();
      const update = TaskStore.prototype.update;
      vi.spyOn(TaskStore.prototype, 'update').mockImplementationOnce(async function (
        this: TaskStore,
        claim,
      ) {
        await update.call(this, claim);
        if (claim.entry.contentReady) controller.abort();
      });
      const stopped = await new Gateway().call(
        'media_get_task',
        { task_id, wait: true },
        { ...ctx, signal: controller.signal },
      );
      expect(stopped.structuredContent).toMatchObject({ receipts: [task_id], retry_after_seconds: 4 });
      const resume = () => new Gateway().call('media_get_task', { task_id }, ctx);
      clock.mockReturnValue(now + 3999);
      expect((await resume()).structuredContent).toMatchObject({
        content_pending: true,
        status: 'pending',
        poll_after_seconds: 1,
      });
      clock.mockReturnValue(now + 4000);
      expect((await resume()).structuredContent?.status).toBe('completed');
      expect(calls.map((c) => c.path)).toEqual(['/v1/video', '/v1/jobs/inline', '/v1/content/inline']);
    });
    it.each([2, 12])(
      'persists the announced pickup time for a completed job with Retry-After %i',
      async (retry) => {
        const { runWorker } = await import('../src/tasks/worker.js');
        const { call, ctx, push, responses, calls, cfg, save, root, config, binary } = await fixture();
        cfg.profiles.film.videos.generate.poll.interval = 7;
        await save();
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        push({ id: 'pickup' });
        responses.push((r) =>
          r.writeHead(200, { 'Retry-After': String(retry) }).end('{"status":"completed"}'),
        );
        binary(
          'video/mp4',
          Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d646174', 'hex'),
        );
        const request_id = 'pickup-test';
        const task_id = (await call('media_generate_video', { prompt: 'demo', request_id }))
          .structuredContent?.task_id;
        clock.mockReturnValue(now + 7000);
        const seconds = Math.max(7, retry);
        const due = now + 7000 + seconds * 1000;
        expect((await call('media_get_task', { task_id })).structuredContent).toMatchObject({
          status: 'pending',
          task_id,
          poll_after_seconds: seconds,
        });
        expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
          { task_id, next_poll_at: due },
        ]);
        const once = () => runWorker(root, config, new AbortController().signal, true);
        clock.mockReturnValue(due - 1);
        await once();
        expect(
          (await new Gateway().call('media_recover', { receipt: task_id }, ctx)).structuredContent,
        ).toMatchObject({
          status: 'pending',
          task_id,
          poll_after_seconds: 1,
        });
        expect(calls).toHaveLength(2);
        const status = async () =>
          (await call('media_status', { request_id })).structuredContent?.submission;
        expect(await status()).toMatchObject({ phase: 'recoverable', elapsed_ms: 7000 });
        clock.mockReturnValue(due);
        expect(await once()).toMatchObject({ completed: 1 });
        expect(await status()).toMatchObject({ phase: 'completed', elapsed_ms: due - now });
        expect(calls.map((c) => c.path)).toEqual(['/v1/video', '/v1/jobs/pickup', '/v1/content/pickup']);
      },
    );
    it.each([undefined, '2', '14'])(
      'reschedules the worker after late cancellation with Retry-After %s',
      async (retry) => {
        const { runWorker } = await import('../src/tasks/worker.js');
        const { call, generate, push, responses, calls, cfg, save, root, config } = await fixture();
        cfg.profiles.queue.images.generate.poll.interval = 7;
        await save();
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        push({ id: 'late-cancel' });
        responses.push((res) => res.writeHead(202, retry ? { 'Retry-After': retry } : {}).end());
        push({ status: 'cancelled' });
        const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
        const requested = now + 20000;
        clock.mockReturnValue(requested);
        const seconds = Math.max(7, Number(retry ?? 0));
        const due = requested + seconds * 1000;
        expect((await call('media_cancel_task', { task_id })).structuredContent).toMatchObject({
          status: 'pending',
          task_id,
          poll_after_seconds: seconds,
        });
        expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
          { task_id, next_poll_at: due },
        ]);
        const once = () => runWorker(root, config, new AbortController().signal, true);
        clock.mockReturnValue(due - 1);
        await once();
        expect(calls).toHaveLength(2);
        clock.mockReturnValue(due);
        expect(await once()).toMatchObject({ completed: 0, cancelled: 1 });
        expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
      },
    );
    it.each([undefined, '2', '12'])(
      'uses the longer content delay across restarts for Retry-After %s',
      async (retry) => {
        const { call, ctx, push, responses, calls, cfg, save } = await fixture();
        cfg.profiles.film.videos.generate.poll.interval = 7;
        await save();
        const seconds = Math.max(7, Number(retry ?? 0));
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        push({ id: 'preparing' }, { status: 'completed' });
        responses.push((r) => r.writeHead(202, retry ? { 'Retry-After': retry } : {}).end());
        const task_id = (await call('media_generate_video', { prompt: 'demo' })).structuredContent?.task_id;
        clock.mockReturnValue(now + 7000);
        expect((await call('media_get_task', { task_id })).structuredContent).toMatchObject({
          status: 'pending',
          task_id,
          poll_after_seconds: seconds,
        });
        expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
          { task_id, next_poll_at: now + 7000 + seconds * 1000 },
        ]);
        clock.mockReturnValue(now + 6999 + seconds * 1000);
        expect(
          (await new Gateway().call('media_recover', { receipt: task_id }, ctx)).structuredContent,
        ).toMatchObject({
          status: 'pending',
          task_id,
          poll_after_seconds: 1,
        });
        expect(calls.map((c) => c.path)).toEqual([
          '/v1/video',
          '/v1/jobs/preparing',
          '/v1/content/preparing',
        ]);
      },
    );
    it('defers authenticated content across restarts and never cancels a finished job', async () => {
      const { call, ctx, push, responses, binary, calls } = await fixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      push({ id: 'delayed' });
      responses.push(
        (r) => r.writeHead(200, { 'Retry-After': '30' }).end('{"status":"completed"}'),
        (r) => r.writeHead(202, { 'Retry-After': '8' }).end(),
      );
      binary(
        'video/mp4',
        Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d646174', 'hex'),
      );
      const start = await call('media_generate_video', { prompt: 'demo', request_id: 'late-content' });
      const task_id = start.structuredContent?.task_id;
      const poll = () => new Gateway().call('media_get_task', { task_id }, ctx);
      expect((await poll()).structuredContent).toMatchObject({
        status: 'pending',
        task_id,
        poll_after_seconds: 30,
      });
      clock.mockReturnValue(now + 20000);
      expect((await call('media_cancel_task', { task_id })).isError).toBe(true);
      expect(
        (await call('media_status', { request_id: 'late-content' })).structuredContent?.submission,
      ).toMatchObject({ elapsed_ms: 0, phase: 'recoverable' });
      clock.mockReturnValue(now + 29999);
      expect((await poll()).structuredContent?.poll_after_seconds).toBe(1);
      expect(calls).toHaveLength(2);
      clock.mockReturnValue(now + 30000);
      expect((await poll()).structuredContent).toMatchObject({
        status: 'pending',
        task_id,
        poll_after_seconds: 8,
      });
      clock.mockReturnValue(now + 37000);
      expect((await poll()).structuredContent?.poll_after_seconds).toBe(1);
      expect(calls).toHaveLength(3);
      clock.mockReturnValue(now + 38000);
      expect((await poll()).structuredContent?.status).toBe('completed');
      expect(calls.map((c) => c.path)).toEqual([
        '/v1/video',
        '/v1/jobs/delayed',
        '/v1/content/delayed',
        '/v1/content/delayed',
      ]);
      expect(
        (await call('media_status', { request_id: 'late-content' })).structuredContent?.submission,
      ).toMatchObject({
        phase: 'completed',
        receipts: [],
      });
    });
    it('resumes only the original content endpoint after an interrupted result', async () => {
      const { call, cfg, save, push, responses, calls, binary } = await fixture();
      push({ id: 'result' }, { status: 'completed' });
      responses.push((r) => r.writeHead(503, { 'Retry-After': '12' }).end());
      binary(
        'video/mp4',
        Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d646174', 'hex'),
      );
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const task_id = (await call('media_generate_video', { prompt: 'demo' })).structuredContent?.task_id;
      const poll = () => call('media_get_task', { task_id });
      expect((await poll()).structuredContent).toMatchObject({
        retry_after_seconds: 12,
        receipts: [task_id],
      });
      clock.mockReturnValue(now + 12000);
      const job = cfg.profiles.film.videos.generate.poll;
      job.content_path = 'changed/{id}';
      await save();
      expect((await poll()).isError).toBe(true);
      expect(calls).toHaveLength(3);
      job.content_path = 'content/{id}';
      await save();
      expect((await poll()).structuredContent?.status).toBe('completed');
      expect(calls.map((c) => c.path)).toEqual([
        '/v1/video',
        '/v1/jobs/result',
        '/v1/content/result',
        '/v1/content/result',
      ]);
    });
    it('reports the persisted delay when interrupted before the first poll', async () => {
      const { api, ctx, responses, calls, call } = await fixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      responses.push((res) => res.writeHead(202, { 'Retry-After': '4' }).end('{"id":"first-poll"}'));
      const controller = new AbortController();
      const start = api.call(
        'media_generate_image',
        { profile: 'queue', prompt: 'first', wait: true },
        { ...ctx, signal: controller.signal },
      );
      try {
        await vi.waitFor(async () => {
          expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
            { status: 'in_use', next_poll_at: now + 4000 },
          ]);
        });
      } finally {
        controller.abort();
        await start;
      }
      const result = (await start).structuredContent;
      expect(result).toMatchObject({ submitted: true, retry_after_seconds: 4 });
      const task_id = (result?.receipts as string[] | undefined)?.[0];
      expect(task_id).toBeTypeOf('string');
      clock.mockReturnValue(now + 3000);
      expect(
        (await new Gateway().call('media_get_task', { task_id }, ctx)).structuredContent,
      ).toMatchObject({
        status: 'pending',
        poll_after_seconds: 1,
      });
      expect(calls.map((c) => c.method)).toEqual(['POST']);
    });
    it.each([204, 200])(
      'requires confirmation before retiring a cancellation with empty HTTP %i',
      async (http) => {
        const { call, generate, push, responses, calls } = await fixture();
        push({ id: 'empty' });
        responses.push((r) => r.writeHead(http).end());
        const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
        const result = await call('media_cancel_task', { task_id });
        expect(result.structuredContent).toMatchObject(
          http === 204
            ? { status: 'cancelled', receipts: [] }
            : { status: 'pending', task_id, receipts: [task_id] },
        );
        expect(calls).toHaveLength(2);
      },
    );
    it('counts a confirmed cancellation separately in the worker', async () => {
      const { runWorker } = await import('../src/tasks/worker.js');
      const { root, config, generate, push, calls } = await fixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      push({ id: 'worker' }, { status: 'cancelled' });
      await generate({ profile: 'queue', wait: false });
      clock.mockReturnValue(now + 2000);
      expect(await runWorker(root, config, new AbortController().signal, true)).toEqual({
        completed: 0,
        cancelled: 1,
        pending: 0,
        failed: 0,
      });
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    });
    it('respects a cancellation delay and stops the workflow on every resume', async () => {
      const { call, responses, push, calls } = await fixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const args = {
        workflow_id: 'cancel-pending-flow',
        steps: [
          { tool: 'media_generate_image', arguments: { prompt: 'one', profile: 'queue' } },
          { tool: 'media_generate_image', arguments: { prompt: 'two' } },
        ],
      };
      const plan = await call('media_plan_workflow', args);
      const run = { ...args, plan_id: plan.structuredContent?.plan_id };
      push({ id: 'workflow' });
      responses.push((r) => r.writeHead(202, { 'Retry-After': '12' }).end());
      push({ status: 'cancelled' });
      const task_id = (await call('media_run_workflow', run)).structuredContent?.task_id;
      expect((await call('media_cancel_task', { task_id })).structuredContent?.status).toBe('pending');
      clock.mockReturnValue(now + 11000);
      expect((await call('media_run_workflow', run)).structuredContent).toMatchObject({
        status: 'pending',
        task_id,
        poll_after_seconds: 1,
      });
      expect(calls).toHaveLength(2);
      clock.mockReturnValue(now + 12000);
      for (const recover_only of [true, false]) {
        expect(
          (await call('media_run_workflow', { ...run, recover_only })).structuredContent,
        ).toMatchObject({
          status: 'failed',
          failed_step: 1,
          next_action: 'check_provider_history',
          submitted: false,
        });
      }
      expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
    });
    it.each(['media_get_task', 'media_cancel_task'] as const)(
      'keeps the delay when %s receives incomplete JSON after successful headers',
      async (tool) => {
        const { call, generate, push, responses, calls, ctx } = await fixture();
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        push({ id: 'truncated' });
        responses.push((r) => r.writeHead(200, { 'Retry-After': '4' }).end('{"status":'));
        const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
        const result = await call(tool, { task_id });
        expect(result.structuredContent).toMatchObject({ receipts: [task_id], retry_after_seconds: 4 });
        clock.mockReturnValue(now + 3000);
        expect(
          (await new Gateway().call('media_get_task', { task_id }, ctx)).structuredContent,
        ).toMatchObject({
          status: 'pending',
          poll_after_seconds: 1,
        });
        expect(calls).toHaveLength(2);
      },
    );
    it.each([202, 200])(
      'retains the receipt after HTTP %i cancelling until a terminal poll',
      async (http) => {
        const { call, generate, push, responses, calls, ctx } = await fixture();
        const now = Date.UTC(2026, 3, 5, 12);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        const request_id = 'cancel-pending';
        push({ id: 'pending' });
        responses.push((r) =>
          r
            .writeHead(http, { 'Content-Type': 'application/json', 'Retry-After': '10' })
            .end('{"status":"cancelling"}'),
        );
        push({ status: 'canceled' });
        const task_id = (await generate({ profile: 'queue', wait: false, request_id })).structuredContent
          ?.task_id;
        const cancel = await call('media_cancel_task', { task_id });
        expect(cancel.structuredContent).toMatchObject({
          status: 'pending',
          task_id,
          receipts: [task_id],
          poll_after_seconds: 10,
          submitted: false,
        });
        expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
          phase: 'recoverable',
          receipts: [{ task_id, next_poll_at: now + 10000 }],
        });
        expect((await call('media_history')).structuredContent?.items).toMatchObject([
          { status: 'pending' },
        ]);
        expect(
          (await new Gateway().call('media_get_task', { task_id }, ctx)).structuredContent?.status,
        ).toBe('pending');
        expect(calls).toHaveLength(2);
        clock.mockReturnValue(now + 10000);
        expect((await call('media_get_task', { task_id })).structuredContent).toMatchObject({
          status: 'cancelled',
          receipts: [],
        });
        expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
          phase: 'cancelled',
          receipts: [],
        });
        expect((await call('media_history')).structuredContent?.items).toMatchObject([
          { status: 'cancelled' },
        ]);
        expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
      },
    );
    it('can retrieve a completed job after an empty 202 cancellation', async () => {
      const { call, generate, push, standard, responses, calls } = await fixture();
      push({ id: 'late' });
      responses.push((r) => r.writeHead(202).end());
      push({ status: 'completed', ...standard });
      const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
      expect((await call('media_cancel_task', { task_id })).structuredContent?.status).toBe('pending');
      expect((await call('media_get_task', { task_id })).structuredContent?.status).toBe('completed');
      expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
    });
    it('reports a provider failure consistently without retrying', async () => {
      const { call, generate, push, calls } = await fixture();
      const request_id = 'provider-failure';
      push({ id: 'failed' }, { status: 'failed' });
      const task_id = (await generate({ profile: 'queue', wait: false, request_id })).structuredContent
        ?.task_id;
      const result = await call('media_get_task', { task_id });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'failed',
        error_code: 'provider_failed',
        next_action: 'check_provider_history',
        receipts: [],
      });
      expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
        phase: 'failed',
        next_action: 'check_provider_history',
      });
      expect((await call('media_history')).structuredContent?.items).toMatchObject([{ status: 'failed' }]);
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    });
    it.each([false, true])(
      'honors successful POST and pending GET delays across restart, wait=%s',
      async (wait) => {
        const { call, generate, ctx, responses, calls } = await fixture();
        const now = Date.UTC(2026, 3, 5, 12);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        responses.push(
          (r) =>
            r
              .writeHead(202, { 'Retry-After': '120', 'Content-Type': 'application/json' })
              .end('{"id":"delay"}'),
          (r) =>
            r
              .writeHead(200, {
                'Retry-After': new Date(now + 160000).toUTCString(),
                'Content-Type': 'application/json',
              })
              .end('{"status":"pending"}'),
        );
        const start = await generate({ profile: 'queue', wait });
        expect(start.structuredContent).toMatchObject({ status: 'pending', poll_after_seconds: 120 });
        const task_id = start.structuredContent?.task_id;
        expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
          { task_id, next_poll_at: now + 120000 },
        ]);
        clock.mockReturnValue(now + 119999);
        expect(
          (await new Gateway().call('media_get_task', { task_id }, ctx)).structuredContent
            ?.poll_after_seconds,
        ).toBe(1);
        expect(calls).toHaveLength(1);
        clock.mockReturnValue(now + 120000);
        expect((await call('media_get_task', { task_id })).structuredContent?.poll_after_seconds).toBe(40);
        expect(
          (await call('media_recover', { receipt: task_id })).structuredContent?.poll_after_seconds,
        ).toBe(40);
        expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
      },
    );
  });
  it('keeps task and submission cancellation flags aligned with recovery after output changes', async () => {
    const { cfg, config, call, generate, push, save, calls } = await fixture();
    const request_id = 'cancellation-route';
    push({ id: 'private-job' }, { cancelled: true });
    const task_id = (await generate({ profile: 'queue', wait: false, request_id })).structuredContent
      ?.task_id;
    const check = async (cancellable: boolean) => {
      const expected = [{ task_id, cancellable }];
      expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject(expected);
      expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
        receipts: expected,
      });
    };
    await check(true);
    await writeFile(config, JSON.stringify({ ...cfg, output: 'changed/images' }));
    await check(false);
    expect((await call('media_cancel_task', { task_id })).isError).toBe(true);
    expect(calls).toHaveLength(1);
    await save();
    await check(true);
    expect((await call('media_cancel_task', { task_id })).structuredContent?.status).toBe('cancelled');
    expect(calls).toHaveLength(2);
  });
  it('handles image-to-video, cancellation and unsupported cancellation', async () => {
    const { root, call, png, push, calls, cfg, save, generate } = await fixture();
    await writeFile(join(root, 'image.png'), png);
    push({ id: 'video2' }, { cancelled: true }, { id: 'one' });
    const start = await call('media_generate_video', { image: 'image.png', prompt: 'move' });
    expect(calls[0]?.path).toBe('/v1/animate');
    expect(calls[0]?.body.includes(png)).toBe(true);
    const cancel = await call('media_cancel_task', { task_id: start.structuredContent?.task_id });
    expect(cancel.structuredContent).toMatchObject({ status: 'cancelled', submitted: false });
    expect(calls[1]?.path).toBe('/v1/jobs/video2/cancel');
    Reflect.deleteProperty(cfg.profiles.queue.images.generate.poll, 'cancel');
    await save();
    const other = await generate({ profile: 'queue', wait: false });
    expect((await call('media_cancel_task', { task_id: other.structuredContent?.task_id })).isError).toBe(
      true,
    );
    expect(calls).toHaveLength(3);
    expect((await call('media_history')).structuredContent?.items).toMatchObject([
      { status: 'pending' },
      { status: 'cancelled' },
    ]);
  });
  it('preserves a partial batch and rejects changes to the result map or endpoint', async () => {
    const { call, generate, push, inline, save, cfg, calls } = await fixture();
    const data = { b64_json: inline };
    push({ id: 'job' }, { status: 'completed', data: [data] }, { status: 'completed', data: [data, data] });
    const r = await generate({ profile: 'queue', wait: false, n: 2 });
    const receipt = r.structuredContent?.task_id;
    const first = await call('media_get_task', { task_id: receipt });
    expect(first.isError).toBe(true);
    expect(first.structuredContent?.files).toHaveLength(1);
    expect(first.structuredContent?.receipts).toEqual([receipt]);
    expect((await call('media_list_tasks')).structuredContent?.items).toMatchObject([
      { task_id: receipt, cancellable: false, content_pending: true, progress: null },
    ]);
    expect((await call('media_cancel_task', { task_id: receipt })).isError).toBe(true);
    expect(calls).toHaveLength(2);
    const op = cfg.profiles.queue.images.generate;
    op.poll.path = 'new/{id}';
    await save();
    expect((await call('media_recover', { receipt })).isError).toBe(true);
    op.poll.path = job.path;
    op.result.url = 'changed';
    await save();
    expect((await call('media_recover', { receipt })).isError).toBe(true);
    op.result.url = 'data.*.url';
    cfg.profiles.queue.images.max_count = 1;
    await save();
    const recovered = await call('media_recover', { receipt });
    expect(recovered.structuredContent).toMatchObject({
      submitted: false,
      files: [expect.stringMatching(/-2\.png$/)],
      errors: [],
      receipts: [],
    });
    expect(calls.map((r) => r.method)).toEqual(['POST', 'GET', 'GET']);
  });
  it('keeps completed inline results recoverable but not cancellable when the first response has no files', async () => {
    const { generate, push, standard, call, ctx, calls } = await fixture();
    push({ id: 'inline' }, { status: 'completed', data: [] }, { status: 'completed', ...standard });
    const task_id = (await generate({ profile: 'queue', wait: false })).structuredContent?.task_id;
    expect((await call('media_get_task', { task_id })).isError).toBe(true);
    const restarted = new Gateway();
    expect((await restarted.call('media_list_tasks', {}, ctx)).structuredContent?.items).toMatchObject([
      { task_id, kind: 'poll', content_pending: true, cancellable: false, next_poll_at: null },
    ]);
    expect((await restarted.call('media_cancel_task', { task_id }, ctx)).isError).toBe(true);
    expect(calls).toHaveLength(2);
    expect((await restarted.call('media_get_task', { task_id }, ctx)).structuredContent).toMatchObject({
      status: 'completed',
      receipts: [],
      submitted: false,
    });
    expect(calls.map((entry) => entry.method)).toEqual(['POST', 'GET', 'GET']);
  });
  it('retains pickup status and the retry deadline if an inline result temporarily goes back to running', async () => {
    const { generate, call, calls, push, standard } = await fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const request_id = 'inline-retry-wait';
    push(
      { id: 'inline' },
      { status: 'completed', data: [] },
      { status: 'running', progress: 40 },
      { status: 'completed', ...standard },
    );
    const task_id = (await generate({ profile: 'queue', wait: false, request_id })).structuredContent
      ?.task_id;
    const get = () => call('media_get_task', { task_id });
    expect((await get()).isError).toBe(true);
    expect((await get()).structuredContent).toMatchObject({
      status: 'pending',
      content_pending: true,
      poll_after_seconds: 1,
    });
    expect((await call('media_status', { request_id })).structuredContent?.submission).toMatchObject({
      receipts: [
        { task_id, progress: null, next_poll_at: now + 1000, cancellable: false, content_pending: true },
      ],
    });
    clock.mockReturnValue(now + 999);
    expect((await get()).structuredContent).toMatchObject({ status: 'pending', content_pending: true });
    expect((await call('media_cancel_task', { task_id })).isError).toBe(true);
    expect(calls).toHaveLength(3);
    clock.mockReturnValue(now + 1000);
    expect((await get()).structuredContent).toMatchObject({ status: 'completed', receipts: [] });
    expect(calls.map((entry) => entry.method)).toEqual(['POST', 'GET', 'GET', 'GET']);
  });
  it('recovers on missing state; terminal failures retire the receipt', async () => {
    const { generate, push, call, calls } = await fixture();
    push({ id: 'id' }, { status: '' }, { status: 'failed' });
    const r = await generate({ profile: 'queue', wait: false });
    const task_id = r.structuredContent?.task_id;
    const a = await call('media_get_task', { task_id });
    expect(a.structuredContent?.receipts).toEqual([task_id]);
    const b = await call('media_get_task', { task_id });
    expect(b.isError).toBe(true);
    expect(b.structuredContent?.receipts).toEqual([]);
    expect(calls).toHaveLength(3);
  });
  it('stops concurrent recovery of the same code and GETs only once', async () => {
    const { generate, push, standard, call, calls } = await fixture();
    push({ id: 'id' }, { status: 'completed', ...standard });
    const r = await generate({ profile: 'queue', wait: false });
    const task_id = r.structuredContent?.task_id;
    const results = await Promise.all([
      call('media_get_task', { task_id }),
      call('media_get_task', { task_id }),
    ]);
    expect(results.filter((x) => !x.isError)).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });
  it('falls back to waiting when persistence is unavailable and reports safe errors', async () => {
    const { generate, push, standard, calls } = await fixture();
    push({ id: 'id' }, { status: 'completed', ...standard });
    vi.spyOn(TaskStore.prototype, 'begin').mockRejectedValue(Error('PRIVATE_TOKEN'));
    const r = await generate({ profile: 'queue', wait: false });
    expect(r.isError).toBe(false);
    expect(r.structuredContent?.warnings).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });
  it('keeps failed URL receipts and retries downloads without repeating a generation', async () => {
    const { ctx, calls, push, png } = await fixture();
    const remote = 'https://cdn.invalid/private?url=PRIVATE_TOKEN';
    const net: Network = {
      resolve: async () => ['1.1.1.1'],
      request: vi
        .fn()
        .mockResolvedValueOnce({ status: 403, headers: {}, close: vi.fn() })
        .mockResolvedValueOnce({ status: 200, headers: {}, body: [png], close: vi.fn() }),
    };
    const api = new Gateway({ network: net });
    push({ data: [{ url: remote, b64_json: '!' }] });
    const r = await api.call('media_generate_image', { prompt: 'x' }, ctx);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain(key);
    const receipt = ((r.structuredContent?.receipts ?? []) as string[])[0];
    const done = await api.call('media_recover', { receipt }, ctx);
    expect(done.isError).toBe(false);
    expect(done.structuredContent?.receipts).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});
