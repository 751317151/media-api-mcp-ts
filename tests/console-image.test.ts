import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { consoleServer } from '../src/console.js';
import { Gateway } from '../src/gateway.js';
import { makePng, sandbox, wav } from './support.js';

async function studio(single = false) {
  const { root, config } = await sandbox();
  const input = await makePng();
  const output = await makePng(13);
  const calls: { path?: string; body: Buffer; contentType: string }[] = [];
  const responses = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    calls.push({
      path: req.url,
      body: Buffer.concat(chunks),
      contentType: req.headers['content-type'] ?? '',
    });
    started.resolve();
    await responses.promise;
    if (req.url?.includes('/video'))
      return res
        .writeHead(200, { 'Content-Type': 'video/webm' })
        .end(Buffer.from('1a45dfa3000000007765626d0000', 'hex'));
    if (req.url?.includes('/audio')) return res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(wav());
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(output);
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    responses.resolve();
    api.closeAllConnections();
    api.close();
  });
  const addr = api.address();
  if (!addr || typeof addr === 'string') throw Error('No loopback server');
  const route = single
    ? { path: 'transform', image_encoding: 'data_uri' }
    : { path: 'transform', transport: 'multipart' };
  const cfg = {
    version: 2,
    default: 'studio',
    profiles: {
      studio: {
        base_url: `http://127.0.0.1:${addr.port}/v1`,
        model: 'ref-model',
        auth: { type: 'none' },
        images: {
          response_format: 'omit',
          from_image: route,
          generate: { path: 'draw' },
          edit: { path: 'edit', transport: 'multipart' },
        },
        videos: { generate: { path: 'video' }, from_image: { path: 'video/from', transport: 'multipart' } },
        audio: {
          generate: { path: 'audio/effects' },
          speech: { path: 'audio/speech' },
          music: { path: 'audio/music' },
        },
      },
    },
  };
  const text = JSON.stringify(cfg);
  await writeFile(config, text);
  const { server, url } = await consoleServer(root, 0, config);
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { origin, hash } = new URL(url);
  const headers = { Authorization: `Bearer ${hash.slice(1)}`, Origin: origin };
  const state = async () => (await fetch(`${origin}/api/state`, { headers })).json();
  const revision = (await state()).revision;
  const request = (body: FormData | string, override: Record<string, string> = {}) =>
    fetch(`${origin}/api/image-to-image`, {
      method: 'POST',
      headers: { ...headers, 'If-Match': revision, ...override },
      body,
    });
  function form(changes: Record<string, unknown> = {}, images: (Buffer | string)[] = [input]) {
    const data = new FormData();
    data.append(
      'options',
      JSON.stringify({
        confirm_upload: true,
        profile: 'studio',
        model: 'ref-model',
        prompt: 'PRIVATE_PROMPT',
        ...changes,
      }),
    );
    for (const f of images) {
      if (typeof f === 'string') data.append('image', f);
      else data.append('image', new Blob([new Uint8Array(f)], { type: 'image/png' }), 'PRIVATE_NAME.png');
    }
    return data;
  }
  const dir = join(root, 'art_source', 'images');
  const name = '20261228123456-12345678-abc-1.png';
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), input);
  const preview = await fetch(`${origin}/api/preview/image/${name}`, { headers });
  const selected = `${preview.headers.get('x-image-revision')}/${name}`;
  await preview.arrayBuffer();
  return {
    root,
    history: (id: string, auth = headers.Authorization) =>
      fetch(`${origin}/api/history/${id}/assets`, { headers: { ...headers, Authorization: auth } }),
    input,
    output,
    dir,
    name,
    text,
    config,
    form,
    request,
    test: (body: FormData, signal?: AbortSignal) =>
      fetch(`${origin}/api/test`, {
        method: 'POST',
        headers: { ...headers, 'If-Match': revision },
        body,
        signal,
      }),
    lookup: (request_id: string, auth = headers.Authorization) =>
      fetch(`${origin}/api/submission`, {
        method: 'POST',
        headers: { ...headers, Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id }),
      }),
    calls,
    state,
    selected,
    started: started.promise,
    release: () => responses.resolve(),
  };
}

describe('confirmed console image generation', () => {
  it('aborts before dispatch when the console disconnects while preparing', async () => {
    const { form, test, calls, state, release } = await studio();
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const original = Gateway.prototype.call;
    const spy = vi.spyOn(Gateway.prototype, 'call').mockImplementationOnce(async function (
      this: Gateway,
      name,
      input,
      ctx,
      upload,
    ) {
      const signal = ctx?.signal;
      if (!signal) throw Error('Missing disconnect signal');
      const aborted = new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      ready.resolve();
      await aborted;
      try {
        return await original.call(this, name, input, ctx, upload);
      } finally {
        done.resolve();
      }
    });
    try {
      release();
      const stop = new AbortController();
      const response = test(form({ request_id: 'before-dispatch' }), stop.signal).catch(() => null);
      await ready.promise;
      stop.abort();
      expect(await response).toBeNull();
      await done.promise;
      expect(calls).toHaveLength(0);
      expect((await state()).history.total).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
  it('continues one confirmed upload after the page disconnects and exposes only local status', async () => {
    const { form, test, lookup, started, release, calls, selected, dir, name, input, output, state } =
      await studio();
    const request_id = 'PRIVATE_BROWSER_IDENTIFIER';
    const body = () => form({ request_id }, [selected]);
    const stop = new AbortController();
    expect((await lookup(request_id, 'invalid')).status).toBe(401);
    expect((await lookup('bad')).status).toBe(400);
    const pending = test(body(), stop.signal).then(
      (r) => r.status,
      () => 0,
    );
    await Promise.race([
      started,
      pending.then((status) => {
        throw Error(`Unexpected early response ${status}`);
      }),
    ]);
    try {
      const status = await (await lookup(request_id)).json();
      expect(status).toMatchObject({ phase: 'waiting', next_action: 'wait', receipts: [], assets: [] });
      expect((await state()).active_requests).toMatchObject([{ phase: 'waiting' }]);
      expect(JSON.stringify(status)).not.toContain('PRIVATE_');
      stop.abort();
      expect(await pending).toBe(0);
      expect((await (await lookup(request_id)).json()).phase).toBe('waiting');
    } finally {
      release();
    }
    const lookupStatus = async () => await (await lookup(request_id)).json();
    await expect.poll(async () => (await lookupStatus()).phase).toBe('completed');
    const result = await lookupStatus();
    expect(result.assets).toHaveLength(1);
    expect(await readFile(join(dir, result.assets[0].relative_path.split('/').at(-1)))).toEqual(output);
    expect(await readFile(join(dir, name))).toEqual(input);
    expect((await state()).active_requests).toEqual([]);
    expect(await (await test(body())).json()).toMatchObject({
      error_code: 'duplicate_request',
      submitted: false,
    });
    expect(await (await test(form({ request_id, prompt: 'changed' }))).json()).toMatchObject({
      error_code: 'request_id_conflict',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.toString()).not.toContain(request_id);
    expect(await readdir(dir)).toHaveLength(2);
  });
  it('combines library and browser originals, blocks an overlapping submission and saves only results', async () => {
    const {
      form,
      request,
      calls,
      selected,
      input,
      output,
      dir,
      name,
      state,
      started,
      release,
      root,
      history,
      config,
      text,
    } = await studio();
    const second = await makePng(11);
    const pending = request(form({}, [selected, second]));
    await started;
    expect((await request(form())).status).toBe(409);
    release();
    const r = await pending;
    expect(r.status).toBe(200);
    const result = await r.json();
    expect(result).toMatchObject({
      submitted: true,
      status: 'completed',
      media: [{ width: 13, height: 8 }],
      receipts: [],
    });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_NAME|PRIVATE_PROMPT|base64/);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw Error('Missing request');
    expect(call.path).toBe('/v1/transform');
    expect(call.contentType).toMatch(/^multipart/);
    expect(call.body.toString()).not.toContain('PRIVATE_NAME');
    expect(call.body.toString()).toContain('PRIVATE_PROMPT');
    expect(call.body.indexOf(input)).toBeGreaterThan(0);
    expect(call.body.indexOf(second)).toBeGreaterThan(call.body.indexOf(input));
    expect(await readFile(join(dir, name))).toEqual(input);
    expect(await readFile(result.files[0])).toEqual(output);
    expect(await readdir(dir)).toHaveLength(2);
    expect(await readdir(root)).toEqual(['art_source']);
    const current = await state();
    expect(current.history).toMatchObject({ total: 1, items: [{ action: 'image_to_image', saved: 1 }] });
    expect(JSON.stringify(current)).not.toMatch(/PRIVATE_NAME|PRIVATE_PROMPT/);
    const id = current.history.items[0].id;
    expect((await history(id, 'invalid')).status).toBe(401);
    expect(await (await history(id)).json()).toMatchObject({
      assets: [{ asset_id: expect.stringMatching(/^asset:image:/) }],
    });
    expect(await (await history('0'.repeat(32))).json()).toEqual({ assets: [] });
    await writeFile(config, JSON.stringify({ ...JSON.parse(text), history_days: 0 }));
    expect(await (await history(id)).json()).toEqual({ assets: [] });
    await writeFile(config, text);
    await writeFile(result.files[0], second);
    expect(await (await history(id)).json()).toEqual({ assets: [] });
  });
  it('prevents upload when the selected project file changes, or another tab changes the profile', async () => {
    const { form, request, dir, name, selected, calls, release, config, text } = await studio();
    release();
    await writeFile(join(dir, name), await makePng(17));
    const changed = await request(form({}, [selected]));
    expect(changed.status).toBe(400);
    expect((await changed.json()).error).toMatch(/参考图已变化/);
    await writeFile(config, `${text}\n`);
    expect((await request(form())).status).toBe(409);
    expect(calls).toHaveLength(0);
  });
  it('rejects missing consent, unknown options, paths, invalid content and extra images locally', async () => {
    const { input, form, request, calls, release } = await studio(true);
    release();
    expect((await request(form(), { Authorization: 'invalid' })).status).toBe(401);
    expect((await request(form(), { Origin: 'https://example.invalid' })).status).toBe(403);
    const extra = form();
    extra.append('unknown', 'should not send');
    const broken = form();
    broken.set('options', '{');
    for (const invalid of [
      extra,
      broken,
      '{}',
      form({ confirm_upload: false }),
      form({ model: 'unknown' }),
      form({ model: '' }),
      form({ project_dir: 'C:/outside' }),
      form({ image: 'arbitrary.png' }),
      form({ provider: 'other' }),
      form({}, []),
      form({}, [input, input]),
      form({}, ['../outside.png']),
      form({}, ['https://example.invalid/a.png']),
      form({}, [Buffer.alloc(0)]),
      form({}, [Buffer.from('PRIVATE_BAD_IMAGE')]),
    ]) {
      const r = await request(invalid);
      expect(r.status).toBe(400);
      expect(await r.text()).not.toContain('PRIVATE');
    }
    expect(calls).toHaveLength(0);
    expect((await (await request(form())).json()).status).toBe('completed');
    expect(JSON.parse(String(calls[0]?.body))).toEqual({
      prompt: 'PRIVATE_PROMPT',
      model: 'ref-model',
      size: '1024x1024',
      n: 1,
      image: `data:image/png;base64,${input.toString('base64')}`,
    });
  });
});

describe('unified console tests', () => {
  it.each([
    ['image', 'draw', false],
    ['image_to_image', 'transform', true],
    ['edit', 'edit', true],
    ['video', 'video', false],
    ['image_video', 'video/from', true],
    ['speech', 'audio/speech', false],
    ['audio', 'audio/effects', false],
    ['music', 'audio/music', false],
  ] as const)(
    'runs %s through the saved capability and records its actual operation',
    async (capability, path, withImage) => {
      const { form, test, release, input, calls, state } = await studio();
      release();
      const options = {
        capability,
        ...(capability === 'speech'
          ? { voice: 'demo', speed: 1.2 }
          : capability.includes('video')
            ? { fps: 24, duration: 3 }
            : {}),
      };
      const result = await (await test(form(options, withImage ? [input] : []))).json();
      expect(result).toMatchObject({ status: 'completed', submitted: true, errors: [] });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.path).toBe(`/v1/${path}`);
      expect(calls[0]?.body.includes(input)).toBe(withImage);
      if (capability === 'speech')
        expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
          text: 'PRIVATE_PROMPT',
          voice: 'demo',
          speed: 1.2,
        });
      expect((await state()).history.items[0].action).toBe(capability);
    },
  );
  it('rejects mismatched references, missing confirmation, paths, and cross-capability settings before sending', async () => {
    const { form, test, request, release, input, calls } = await studio();
    release();
    for (const invalid of [
      form({ capability: 'image' }),
      form({ capability: 'video' }),
      form({ capability: 'speech' }),
      form({ capability: 'audio', size: '256x256' }, []),
      form({ capability: 'image_video' }, []),
      form({ capability: 'image_video' }, [input, input]),
      form({ capability: 'image', confirm_upload: false }, []),
      form({ capability: 'image', project_dir: 'C:/other' }, []),
      form({ capability: 'unknown' }, []),
    ]) {
      expect((await test(invalid)).status).toBe(400);
    }
    expect((await request(form({ capability: 'image' }, []))).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
