import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseConfig, resolveModel } from '../src/core/config.js';
import { Gateway } from '../src/gateway.js';
import { pollEndpoint } from '../src/providers/endpoints.js';
import { makePng, sandbox, wav } from './support.js';

async function sample(name: string) {
  return JSON.parse(await readFile(`examples/${name}.json`, 'utf8'));
}
async function setup(name: string) {
  const { config, root } = await sandbox();
  const example = await sample(name);
  parseConfig(example);
  const profile = example.profiles[name];
  const calls: { path?: string; method?: string; headers: Record<string, unknown>; body: string }[] = [];
  const replies: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const buf of req) chunks.push(buf);
    calls.push({
      path: req.url,
      method: req.method,
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    });
    const current = replies.shift();
    if (Buffer.isBuffer(current)) res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(current);
    else
      res
        .writeHead(current ? 200 : 500, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(current));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('No address');
  const base = `http://127.0.0.1:${addr.port}${new URL(profile.base_url).pathname}`;
  profile.base_url = base;
  vi.stubEnv(profile.auth.key_env, 'local-only');
  vi.stubEnv('MEDIA_API_TASK_KEY', randomBytes(32).toString('base64'));
  await writeFile(config, JSON.stringify(example));
  const png = await makePng();
  await writeFile(join(root, 'ref.png'), png);
  const call = (tool: string, args: Record<string, unknown>) =>
    new Gateway().call(tool, args, { config, roots: [pathToFileURL(root).href] });
  return { replies, calls, call, png, base, root };
}
afterEach(() => vi.unstubAllEnvs());
describe('provider presets against loopback APIs', () => {
  it.each(['openai', 'gemini', 'flux'])(
    'routes one and four ordered references to the %s image-to-image preset',
    async (name) => {
      const { root, call, replies, calls, base, png } = await setup(name);
      const inputs = [
        { file: 'ref.png', mimeType: 'image/png', bytes: png },
        { file: 'light.jpg', mimeType: 'image/jpeg', bytes: await sharp(png).jpeg().toBuffer() },
        { file: 'color.webp', mimeType: 'image/webp', bytes: await sharp(png).webp().toBuffer() },
        { file: 'outline.png', mimeType: 'image/png', bytes: await makePng(17) },
      ];
      for (const f of inputs.slice(1)) await writeFile(join(root, f.file), f.bytes);
      const catalog = await call('media_list_models', { capability: 'image_to_image' });
      expect(catalog.structuredContent?.models).toMatchObject([
        { profile: name, max_input_images: 4, max_count: 1 },
      ]);
      expect(calls).toHaveLength(0);
      const data = png.toString('base64');
      const prompt = 'keep the composition of the first image';
      for (const count of [1, 4]) {
        const refs = inputs.slice(0, count);
        const paths = refs.map((f) => f.file);
        const b64 = refs.map((f) => f.bytes.toString('base64'));
        if (name === 'flux') {
          replies.push(
            { id: 'job', polling_url: `${base}/get_result?id=job` },
            { status: 'Ready', result: { sample: `data:image/png;base64,${data}` } },
          );
        } else if (name === 'gemini') {
          replies.push({ candidates: [{ content: { parts: [{ inlineData: { data } }] } }] });
        } else replies.push({ data: [{ b64_json: data }] });
        const offset = calls.length;
        let result = await call('media_generate_image', { prompt, images: paths, wait: false });
        const post = calls[offset];
        expect(post?.method).toBe('POST');
        expect(post?.body).not.toMatch(/ref\.png|light\.jpg|color\.webp|outline\.png|strength/);
        if (name === 'flux') {
          expect(result.structuredContent?.status).toBe('pending');
          expect(post?.path).toBe('/v1/flux-2-pro');
          expect(JSON.parse(post?.body ?? '')).toEqual({
            prompt,
            width: 1024,
            height: 1024,
            ...Object.fromEntries(b64.map((v, i) => [i ? `input_image_${i + 1}` : 'input_image', v])),
          });
          result = await call('media_get_task', { task_id: result.structuredContent?.task_id });
        } else if (name === 'gemini') {
          expect(post?.path).toContain(':generateContent');
          expect(JSON.parse(post?.body ?? '').contents).toEqual([
            {
              parts: [
                { text: prompt },
                ...refs.map((f, i) => ({ inlineData: { mimeType: f.mimeType, data: b64[i] } })),
              ],
            },
          ]);
        } else {
          expect(post?.path).toBe('/v1/images/edits');
          expect(post?.body.match(/name="image\[\]"/g)).toHaveLength(count);
          expect(post?.body.match(/filename="input-\d+\.\w+"/g)).toEqual(
            refs.map((f, i) => `filename="input-${i + 1}.${f.file.split('.').at(-1)}"`),
          );
        }
        expect(result.structuredContent).toMatchObject({ status: 'completed', receipts: [] });
        const files = result.structuredContent?.files as string[];
        expect(files).toHaveLength(1);
        expect(await readFile(files[0] ?? '')).toEqual(png);
        expect(calls.slice(offset).map((c) => c.method)).toEqual(
          name === 'flux' ? ['POST', 'GET'] : ['POST'],
        );
      }
    },
  );
  it('lists only adjustable fields and rejects ignored overrides before a paid request', async () => {
    const { call, calls } = await setup('runway');
    const catalog = await call('media_list_models', { capability: 'video' });
    expect(catalog.structuredContent?.models).toMatchObject([{ controls: ['size', 'duration'] }]);
    const bad = await call('media_generate_video', { prompt: 'text', fps: 24 });
    expect(bad.structuredContent).toMatchObject({ submitted: false, status: 'failed' });
    expect(calls).toHaveLength(0);
    const gem = await setup('gemini');
    const still = await gem.call('media_generate_image', { prompt: 'text', size: '512x512' });
    expect(still.structuredContent).toMatchObject({ submitted: false, status: 'failed' });
    expect(gem.calls).toHaveLength(0);
  });
  it('uses the configured Runway version for both POST and GET, checks size and converts progress', async () => {
    const { call, calls, replies, png } = await setup('runway');
    replies.push({ id: 'movie' }, { status: 'RUNNING', progress: 0.45 }, { id: 'still' });
    for (const bad of [{ duration: 11 }, { prompt: 'x'.repeat(1001) }, { size: '100x100' }]) {
      expect(
        (await call('media_generate_video', { prompt: 'a', ...bad })).structuredContent?.submitted,
      ).toBe(false);
    }
    const pending = await call('media_generate_video', { prompt: 'demo', duration: 5 });
    const next = await call('media_get_task', { task_id: pending.structuredContent?.task_id });
    expect(next.structuredContent).toMatchObject({ progress: 45, poll_after_seconds: 5 });
    await call('media_generate_video', { prompt: 'demo', image: 'ref.png', size: '720x1280' });
    expect(calls.map((c) => c.path)).toEqual([
      '/v1/text_to_video',
      '/v1/tasks/movie',
      '/v1/image_to_video',
    ]);
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      model: 'gen4.5',
      ratio: '1280:720',
      duration: 5,
      promptText: 'demo',
    });
    for (const call of calls)
      expect(call.headers).toMatchObject({
        'x-runway-version': '2024-11-06',
        authorization: 'Bearer local-only',
      });
    expect(JSON.parse(calls[2]?.body ?? '')).toMatchObject({
      ratio: '720:1280',
      promptImage: `data:image/png;base64,${png.toString('base64')}`,
    });
  });
  it('substitutes only a single valid voice ID and translates seconds to milliseconds', async () => {
    const { call, calls, replies } = await setup('elevenlabs');
    replies.push(wav(), wav(), wav());
    for (const voice of ['../x', ' x', 'id/foo', 'id?api=1', '%2f', 'a#b', 'a:b'])
      expect((await call('media_generate_speech', { text: 'a', voice })).isError).toBe(true);
    expect((await call('media_generate_audio', { prompt: 'a', duration: 32 })).isError).toBe(true);
    expect((await call('media_generate_music', { prompt: 'a', duration: 1 })).isError).toBe(true);
    expect(
      (await call('media_generate_speech', { text: 'test', voice: 'Voice_01', speed: 1.1 })).isError,
    ).toBe(false);
    expect((await call('media_generate_audio', { prompt: 'wind', duration: 2 })).isError).toBe(false);
    expect((await call('media_generate_music', { prompt: 'original', duration: 12.5 })).isError).toBe(
      false,
    );
    expect(calls.map((c) => c.path)).toEqual([
      '/v1/text-to-speech/Voice_01',
      '/v1/sound-generation',
      '/v1/music',
    ]);
    for (const c of calls) expect(c.headers['xi-api-key']).toBe('local-only');
    expect(JSON.parse(calls[0]?.body ?? '')).toMatchObject({
      text: 'test',
      voice_settings: { speed: 1.1 },
    });
    expect(JSON.parse(calls[1]?.body ?? '')).toMatchObject({ text: 'wind', duration_seconds: 2 });
    expect(JSON.parse(calls[2]?.body ?? '')).toMatchObject({ prompt: 'original', music_length_ms: 12500 });
  });
  it('uses the original BFL job query on restart and never follows arbitrary polling links', async () => {
    const { call, calls, replies, png, base } = await setup('flux');
    const url = `${base}/get_result?id=job-123`;
    replies.push(
      { id: 'job-123', polling_url: url },
      { status: 'Ready', result: { sample: `data:image/png;base64,${png.toString('base64')}` } },
      { id: 'test', polling_url: 'https://third.invalid/v1/get_result?id=test' },
    );
    const submit = await call('media_edit_image', { prompt: 'demo', images: ['ref.png'], wait: false });
    expect(submit.structuredContent?.status).toBe('pending');
    const done = await call('media_get_task', { task_id: submit.structuredContent?.task_id });
    expect(done.isError).toBe(false);
    expect((await call('media_generate_image', { prompt: 'second', wait: false })).isError).toBe(true);
    expect(calls.map((c) => c.path)).toEqual([
      '/v1/flux-2-pro',
      '/v1/get_result?id=job-123',
      '/v1/flux-2-pro',
    ]);
    expect(JSON.parse(calls[0]?.body ?? '')).toMatchObject({
      input_image: png.toString('base64'),
      width: 1024,
    });
    expect(calls[1]?.headers['x-key']).toBe('local-only');
  });
  it('pins BFL polling to a matching endpoint, approved origin and exact task ID', async () => {
    const target = resolveModel(parseConfig(await sample('flux')), 'image', {});
    const url = 'https://api.eu1.bfl.ai/v1/get_result?id=abc';
    expect(pollEndpoint(target, 'abc', url)).toBe(url);
    for (const v of [
      undefined,
      'https://cdn.invalid/x',
      `${url}xyz`,
      `${url}&other=1`,
      `${url}#a`,
      url.replace('/v1/', '/v2/'),
      url.replace('https:', 'http:'),
      url.replace('api.eu1', 'delivery.eu1'),
      url.replace('bfl.ai', 'bfl.ai.invalid'),
      url.replace('api.eu1', 'user@api.eu1'),
    ])
      expect(() => pollEndpoint(target, 'abc', v)).toThrow();
  });
  it('keeps OpenAI image calls free of unsupported response_format and includes the upload', async () => {
    const { call, calls, replies, png } = await setup('openai');
    const result = { data: [{ b64_json: png.toString('base64') }] };
    replies.push(result, result);
    expect((await call('media_generate_image', { prompt: 'test' })).isError).toBe(false);
    expect((await call('media_edit_image', { prompt: 'edit', images: ['ref.png'] })).isError).toBe(false);
    expect(JSON.parse(calls[0]?.body ?? '')).not.toHaveProperty('response_format');
    expect(calls[1]?.body).toContain('name="image[]"');
    expect(calls[1]?.body).not.toContain('response_format');
  });
  it('maps Gemini REST image edits including mixed inline and text parts', async () => {
    const { call, calls, replies, png } = await setup('gemini');
    const inlineData = { data: png.toString('base64'), mimeType: 'image/png' };
    replies.push({ candidates: [{ content: { parts: [{ text: 'ignore' }, { inlineData }] } }] });
    const done = await call('media_edit_image', { prompt: 'edit', images: ['ref.png'] });
    expect(done.isError).toBe(false);
    expect(calls[0]?.path).toBe('/v1beta/models/gemini-3.1-flash-image:generateContent');
    expect(JSON.parse(calls[0]?.body ?? '')).toMatchObject({
      contents: [{ parts: [{ text: 'edit' }, { inlineData }] }],
    });
    expect(calls[0]?.headers['x-goog-api-key']).toBe('local-only');
  });
});
