import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { consoleServer } from '../src/console.js';
import { starter } from '../src/core/config.js';
import { MiB } from '../src/core/errors.js';
import { modelLookup, providerModels } from '../src/providers/models.js';
import { sandbox } from './support.js';

const vault = vi.hoisted(() => new Map<string, string>());
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(
      public service: string,
      public id: string,
    ) {}
    async getPassword() {
      return vault.get(this.id) ?? null;
    }
  },
}));
async function fixture(handler: RequestListener) {
  const { root, config } = await sandbox();
  const calls: string[] = [];
  const api = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    handler(req, res);
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  if (!address || typeof address === 'string') throw Error('no listener');
  const base_url = `http://127.0.0.1:${address.port}/v1/`;
  const { url, server } = await consoleServer(root, 0, config);
  onTestFinished(() => {
    for (const listener of [server, api]) {
      listener.closeAllConnections();
      listener.close();
    }
    vault.clear();
    vi.unstubAllEnvs();
  });
  const { origin, hash } = new URL(url);
  const headers = {
    Authorization: `Bearer ${hash.slice(1)}`,
    Origin: origin,
    'Content-Type': 'application/json',
  };
  const state = async () => (await fetch(`${origin}/api/state`, { headers })).json();
  const { revision } = await state();
  const defaults = { name: 'studio', revision, base_url, auth: { type: 'none' } };
  function query(values: Record<string, unknown> = {}, overrides: Partial<typeof headers> = {}) {
    return fetch(`${origin}/api/models`, {
      method: 'POST',
      headers: { ...headers, ...overrides },
      body: JSON.stringify({ ...defaults, ...values }),
    });
  }
  return { query, config, state, calls, base_url, defaults };
}

describe('on-demand model catalog', () => {
  it('checks an unsaved key without writing it, generating or returning the raw response', async () => {
    const secret = 'local-dummy-1';
    const { query, config, calls, state } = await fixture((req, res) => {
      if (req.headers.authorization !== `Bearer ${secret}` || req.headers['x-api-version'] !== '2026-01')
        return res.writeHead(401).end();
      res.end(
        JSON.stringify({
          data: [
            { id: 'image-v1', owned_by: secret },
            { id: 'image-v1' },
            'audio-v1',
            null,
            5,
            {},
            { id: '  ' },
            { id: secret },
            { id: `text-${secret}` },
            { id: 'bad\nid' },
            { id: 'x'.repeat(257) },
            { id: 'vendor/name:2' },
          ],
        }),
      );
    });
    expect(calls).toEqual([]);
    const r = await query({ auth: { type: 'bearer' }, secret, headers: { 'X-API-Version': '2026-01' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ models: ['image-v1', 'audio-v1', 'vendor/name:2'], partial: false });
    expect((await state()).history.total).toBe(0);
    expect(existsSync(config)).toBe(false);
    expect(vault.size).toBe(0);
    expect(calls).toEqual(['GET /v1/models']);
  });
  it('uses the saved key only for the matching name, authentication and base URL and keeps typed overrides temporary', async () => {
    const { query, config, state, calls, base_url } = await fixture((req, res) => {
      const key = req.headers['x-studio-key'];
      if (!key) return res.writeHead(403).end();
      res.end(
        JSON.stringify([
          { model_id: key === 'stored-example' ? 'saved' : 'temporary', name: 'do not use display name' },
        ]),
      );
    });
    const auth = { type: 'header', header: 'X-Studio-Key' };
    const cfg = starter(base_url, 'original', 'studio');
    Object.assign(cfg.profiles.studio?.auth ?? {}, auth);
    await writeFile(config, JSON.stringify(cfg));
    vault.set(`studio@${base_url.slice(0, -1)}`, 'stored-example');
    const { revision } = await state();
    expect((await query()).status).toBe(409);
    for (const different of [
      { name: 'alt' },
      { base_url: `${base_url}new` },
      { auth: { type: 'bearer' } },
      { auth: { ...auth, header: 'X-New' } },
    ]) {
      expect((await query({ auth, revision, ...different })).status).toBe(400);
    }
    expect(calls).toEqual([]);
    expect(await (await query({ auth, revision, base_url: base_url.slice(0, -1) })).json()).toMatchObject({
      models: ['saved'],
    });
    expect(await (await query({ auth, revision, secret: 'temporary-key' })).json()).toMatchObject({
      models: ['temporary'],
    });
    expect([...vault.values()]).toEqual(['stored-example']);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(cfg);
    expect(existsSync(`${config}.bak`)).toBe(false);
    expect(calls).toEqual(['GET /v1/models', 'GET /v1/models']);
  });
  it('uses a saved environment binding and follows only a bounded page token at the original path', async () => {
    const auth = { type: 'header', header: 'X-Test-Key', key_env: 'LOCAL_MEDIA_MODEL_MOCK' };
    vi.stubEnv(auth.key_env, 'env-local-example');
    const { query, base_url, config, calls, state } = await fixture((req, res) => {
      if (req.headers['x-test-key'] !== 'env-local-example') return res.writeHead(401).end();
      const next = req.url?.includes('pageToken');
      res.end(
        JSON.stringify({
          models: [{ name: next ? 'models/image-two' : 'models/image-one' }],
          nextPageToken: next ? undefined : 'abc&=12',
        }),
      );
    });
    expect((await query({ auth })).status).toBe(400);
    const cfg = starter(base_url, 'original', 'studio');
    Object.assign(cfg.profiles.studio?.auth ?? {}, auth);
    await writeFile(config, JSON.stringify(cfg));
    const { revision } = await state();
    expect((await query({ revision, auth: { ...auth, key_env: 'OTHER_TEST_KEY' } })).status).toBe(400);
    expect((await query({ revision, auth, base_url: `${base_url}another` })).status).toBe(400);
    expect((await query({ revision, auth, secret: 'new-test' })).status).toBe(400);
    expect(await (await query({ auth, revision })).json()).toEqual({
      models: ['image-one', 'image-two'],
      partial: false,
    });
    expect(calls).toEqual(['GET /v1/models', 'GET /v1/models?pageToken=abc%26%3D12']);
    vi.stubEnv(auth.key_env, undefined);
    expect(await (await query({ auth, revision })).text()).toContain('环境变量');
    expect(calls).toHaveLength(2);
  });
  it('keeps authentication, only accepts valid connection fields, and never follows redirects', async () => {
    const { calls, query } = await fixture((_req, res) =>
      res.writeHead(302, { location: '/different' }).end('private-message'),
    );
    expect((await query({}, { Authorization: '' })).status).toBe(401);
    expect((await query({}, { Origin: 'https://unrelated.test' })).status).toBe(403);
    for (const options of [
      { name: '123' },
      { path: '/alt' },
      { secret: 'invalid key' },
      { secret: 'extra' },
      { auth: { type: 'bearer' } },
      { base_url: 'http://example.test/v1' },
      { auth: { type: 'header', header: 'Host' } },
      { auth: { type: 'header', header: 'X-API-Version' }, headers: { 'X-API-Version': '2' } },
    ]) {
      expect((await query(options)).status).toBe(400);
    }
    const response = await query();
    expect(await response.text()).toContain('不支持重定向');
    expect(calls).toEqual(['GET /v1/models']);
  });
  it.each([401, 403, 404, 405, 429, 524])(
    'maps HTTP %i to a useful message without body or headers',
    async (status) => {
      const { query, calls } = await fixture((_req, res) => res.writeHead(status).end('private-message'));
      const result = await query();
      const text = await result.text();
      expect(text).toContain(`HTTP ${status}`);
      expect(text).not.toContain('private-message');
      expect(calls).toEqual(['GET /v1/models']);
    },
  );
  it('handles empty, malformed, too large or repeated pages and stops at the row limit', async () => {
    const { query, calls, base_url } = await fixture((req, res) => {
      switch (req.url?.split('/')[1]) {
        case 'empty':
          return res.end('[]');
        case 'html':
          return res.end('<html>private</html>');
        case 'large':
          return res.writeHead(200, { 'Content-Length': 5 * MiB }).end('x');
        case 'rows':
          return res.end(JSON.stringify(Array.from({ length: 2001 }, (_, i) => `id-${i}`)));
        case 'repeat':
          return res.end(JSON.stringify({ models: ['a', 'b'], nextPageToken: 'same' }));
        default:
          return res.end('{"unknown":"private"}');
      }
    });
    const read = async (name: string) =>
      (await query({ base_url: base_url.replace('/v1/', `/${name}`) })).json();
    expect(await read('empty')).toEqual({ models: [], partial: false });
    expect((await read('html')).error).toContain('JSON');
    expect((await read('bad')).error).toContain('未识别');
    expect((await read('large')).error).toContain('过大');
    const result = await read('rows');
    expect(result.models).toHaveLength(2000);
    expect(result.partial).toBe(true);
    expect(await read('repeat')).toEqual({ models: ['a', 'b'], partial: true });
    expect(calls).toHaveLength(7);
  });
  it('cancels pending lookup when the caller leaves', async () => {
    const { defaults } = await fixture(() => {});
    const stop = new AbortController();
    const result = providerModels(modelLookup.parse(defaults), undefined, stop.signal);
    stop.abort();
    await expect(result).rejects.toThrow('无法连接');
  });
});
