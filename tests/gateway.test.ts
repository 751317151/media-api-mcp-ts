import { randomBytes } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Network } from '../src/core/transport.js';
import { Gateway } from '../src/gateway.js';
import { httpServer } from '../src/server.js';
import { TaskStore } from '../src/tasks/store.js';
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
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('no port');
  const base_url = `http://127.0.0.1:${addr.port}/v1`;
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

describe('offline discovery and paid-call preflight', () => {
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
describe('submission and delivery', () => {
  it('delivers out-of-order downloads with a bounded pool, then recovers all missing positions once', async () => {
    const { ctx, push, inline, png, call, calls, root } = await fixture();
    const urls = ['a', 'b', 'c'].map((k) => ({ url: `https://files.invalid/${k}` }));
    const active = new Set<string>();
    let peak = 0;
    let recovering = false;
    const network: Network = {
      resolve: async () => ['1.1.1.1'],
      request: async (url) => {
        active.add(url.pathname);
        peak = Math.max(peak, active.size);
        await new Promise((r) => setTimeout(r, url.pathname === '/a' ? 30 : 5));
        return {
          status: recovering || url.pathname === '/a' ? 200 : 403,
          headers: {},
          body: (async function* () {
            yield png;
          })(),
          close: () => {
            active.delete(url.pathname);
          },
        };
      },
    };
    push({ data: [urls[0], { b64_json: inline }, urls[1], urls[2]] });
    const api = new Gateway({ network });
    const result = await api.call('media_generate_image', { prompt: 'batch', n: 4 }, ctx);
    expect(peak).toBe(2);
    expect(result.structuredContent?.files).toEqual([
      expect.stringMatching(/-1.png$/),
      expect.stringMatching(/-2.png$/),
    ]);
    const receipts = result.structuredContent?.receipts as string[];
    expect(receipts).toHaveLength(2);
    recovering = true;
    for (const [i, receipt] of receipts.entries()) {
      expect((await api.call('media_recover', { receipt }, ctx)).isError).toBe(false);
      expect((await call('media_history')).structuredContent).toMatchObject({
        total: 1,
        items: [{ saved: i + 3, status: i ? 'completed' : 'partial' }],
      });
    }
    expect(await readdir(join(root, 'art_source/images'))).toHaveLength(4);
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
      expect(response.structuredContent?.files).toEqual([expect.stringMatching(/audio[\\/].+\.wav$/)]);
  });
});

describe('long tasks', () => {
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
