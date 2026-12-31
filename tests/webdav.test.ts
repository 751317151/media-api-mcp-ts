import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { consoleServer } from '../src/console.js';
import { CONFIG_LIMIT, starter } from '../src/core/config.js';
import {
  readWebDavSync,
  webdavGet,
  webdavInfo,
  webdavPut,
  webdavSettings,
  webdavTarget,
  writeWebDavSync,
} from '../src/core/webdav.js';
import { TaskStore } from '../src/tasks/store.js';
import { closedUrl, davServer, sandbox } from './support.js';

const envKeys = [
  'MEDIA_API_WEBDAV_URL',
  'MEDIA_API_WEBDAV_USER',
  'MEDIA_API_WEBDAV_PASSWORD',
  'MEDIA_API_WEBDAV_PATH',
] as const;

// 设置 WebDAV 环境变量，并在测试结束时恢复原值。
function setEnv(values: Partial<Record<(typeof envKeys)[number], string>>) {
  const previous = new Map<string, string | undefined>();
  for (const key of envKeys) {
    previous.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  onTestFinished(() => {
    for (const key of envKeys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

describe('WebDAV configuration storage', () => {
  it('validates environment settings and builds encoded targets', () => {
    expect(webdavSettings({})).toBeUndefined();
    expect(webdavSettings({ MEDIA_API_WEBDAV_URL: '   ' })).toBeUndefined();
    expect(
      webdavSettings({ MEDIA_API_WEBDAV_URL: 'https://dav.example/remote.php/dav/files/me/' }),
    ).toEqual({
      url: 'https://dav.example/remote.php/dav/files/me',
      path: 'media-api-mcp-ts-config.json',
    });
    expect(
      webdavSettings({
        MEDIA_API_WEBDAV_URL: 'http://127.0.0.1:8080',
        MEDIA_API_WEBDAV_USER: 'u',
        MEDIA_API_WEBDAV_PASSWORD: 'p',
        MEDIA_API_WEBDAV_PATH: '/folder/a b/',
      }),
    ).toEqual({
      url: 'http://127.0.0.1:8080',
      path: 'folder/a b',
      user: 'u',
      password: 'p',
    });
    expect(webdavSettings({ MEDIA_API_WEBDAV_URL: 'http://localhost:8080' })?.url).toBe(
      'http://localhost:8080',
    );
    expect(webdavTarget({ url: 'https://dav.example/base', path: 'folder/a b/c#d.json' })).toBe(
      'https://dav.example/base/folder/a%20b/c%23d.json',
    );
    const invalidUrl = '请设置 MEDIA_API_WEBDAV_URL 为 HTTPS 地址（本机回环地址可用 HTTP）。';
    expect(() => webdavSettings({ MEDIA_API_WEBDAV_URL: 'not a url' })).toThrow(invalidUrl);
    const badAddress = 'WebDAV 地址不能包含用户名、密码、查询参数或片段；远程地址须使用 HTTPS。';
    expect(() => webdavSettings({ MEDIA_API_WEBDAV_URL: 'http://dav.example/x' })).toThrow(badAddress);
    expect(() => webdavSettings({ MEDIA_API_WEBDAV_URL: 'https://u:p@dav.example/x' })).toThrow(badAddress);
    expect(() => webdavSettings({ MEDIA_API_WEBDAV_URL: 'https://dav.example/x?y=1' })).toThrow(badAddress);
    expect(() => webdavSettings({ MEDIA_API_WEBDAV_URL: 'https://dav.example/x#frag' })).toThrow(
      badAddress,
    );
    expect(() =>
      webdavSettings({ MEDIA_API_WEBDAV_URL: 'https://dav.example', MEDIA_API_WEBDAV_USER: 'u' }),
    ).toThrow('请同时设置 MEDIA_API_WEBDAV_USER 和 MEDIA_API_WEBDAV_PASSWORD。');
    for (const path of ['../x', '/', 'a//b', 'a/./b', 'x'.repeat(513)])
      expect(() =>
        webdavSettings({ MEDIA_API_WEBDAV_URL: 'https://dav.example', MEDIA_API_WEBDAV_PATH: path }),
      ).toThrow('WebDAV 路径无效。');
  });
  it('queries, uploads and downloads configuration with conditional headers', async () => {
    const dav = await davServer({ headStatus: 405 });
    const settings = { url: dav.url, path: 'config.json' };
    expect(await webdavInfo(settings)).toEqual({
      exists: false,
      etag: null,
      modified: null,
      bytes: null,
    });
    expect(dav.state.requests).toContain('HEAD /config.json');
    expect(dav.state.requests).toContain('GET /config.json');
    const created = await webdavPut(settings, '{"a":1}', { createOnly: true });
    expect(created.etag).toBe('"v1"');
    expect(dav.state.puts.at(-1)).toMatchObject({ ifNoneMatch: '*', body: '{"a":1}' });
    expect(await webdavInfo(settings)).toEqual({
      exists: true,
      etag: '"v1"',
      modified: null,
      bytes: 7,
    });
    const updated = await webdavPut(settings, '{"a":2}', { ifMatch: created.etag });
    expect(updated.etag).toBe('"v2"');
    expect(dav.state.puts.at(-1)).toMatchObject({ ifMatch: '"v1"', body: '{"a":2}' });
    await expect(webdavPut(settings, '{}', { ifMatch: '"v1"' })).rejects.toMatchObject({
      code: 'webdav_conflict',
    });
    expect(await webdavGet(settings)).toEqual({ text: '{"a":2}', etag: '"v2"' });
  });
  it('reports authentication, redirect, missing and server failures safely', async () => {
    const redirect = await davServer({ redirect: true });
    await expect(webdavInfo({ url: redirect.url, path: 'config.json' })).rejects.toThrow(
      'WebDAV 请求被重定向，已拒绝。',
    );
    const auth = await davServer({
      auth: `Basic ${Buffer.from('u:p').toString('base64')}`,
    });
    await expect(
      webdavInfo({ url: auth.url, path: 'config.json', user: 'u', password: 'bad' }),
    ).rejects.toThrow('WebDAV 认证失败，请检查用户名和密码。');
    const failing = await davServer({ headStatus: 405, getStatus: 500 });
    await expect(webdavInfo({ url: failing.url, path: 'config.json' })).rejects.toThrow(
      'WebDAV 请求失败（HTTP 500）。',
    );
    const missing = await davServer();
    await expect(webdavGet({ url: missing.url, path: 'config.json' })).rejects.toThrow(
      'WebDAV 上还没有配置文件。',
    );
    const unreachable = await closedUrl();
    await expect(webdavInfo({ url: unreachable, path: 'config.json' })).rejects.toThrow(
      '无法连接 WebDAV 服务。',
    );
  });
  it('reads and writes the local sync record', async () => {
    const { config } = await sandbox();
    expect(await readWebDavSync(config)).toBeUndefined();
    await writeWebDavSync(config, { etag: '"v1"', url: 'https://dav.example', path: 'x.json' });
    expect(await readWebDavSync(config)).toEqual({
      etag: '"v1"',
      url: 'https://dav.example',
      path: 'x.json',
    });
    await writeFile(`${config}.webdav.json`, 'not json');
    expect(await readWebDavSync(config)).toBeUndefined();
    await writeFile(`${config}.webdav.json`, '{"etag":5,"url":1}');
    expect(await readWebDavSync(config)).toEqual({ etag: null, url: undefined, path: undefined });
  });
});

async function consoleFixture() {
  const paths = await sandbox();
  const { server, url } = await consoleServer(paths.root, 0, paths.config);
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const token = new URL(url).hash.slice(1);
  const base = new URL(url).origin;
  const send = (path: string, method: string, body?: unknown, locale = 'zh') =>
    fetch(base + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: base,
        'X-Media-Locale': locale,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...paths, base, send };
}

describe('console WebDAV sync', () => {
  it('binds history cleanup confirmation to the local and remote copies, even without an ETag', async () => {
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    const local = JSON.stringify(cfg);
    const dav = await davServer({ text: JSON.stringify({ ...cfg, history_days: 7 }), noEtag: true });
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, root, send } = await consoleFixture();
    await writeFile(config, local);
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    const { revision } = await (await send('/api/state', 'GET')).json();
    const pull = (confirm_history?: string) =>
      send('/api/webdav', 'POST', { action: 'pull', revision, force: true, confirm_history });
    const first = await pull();
    expect(first.status).toBe(409);
    const warning = await first.json();
    expect(warning).toMatchObject({
      code: 'history_confirmation',
      history_days: 7,
      confirmation: expect.any(String),
    });
    const edited = JSON.stringify({ ...cfg, history_days: 60 });
    await writeFile(config, edited);
    const changed = await send(
      '/api/webdav',
      'POST',
      { action: 'pull', revision, confirm_history: warning.confirmation },
      'en',
    );
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({
      code: 'history_confirmation_expired',
      error: expect.stringMatching(/pull again.*review/i),
    });
    expect(await readFile(config, 'utf8')).toBe(edited);
    await writeFile(config, local);
    dav.state.text = JSON.stringify({ ...cfg, history_days: 0 });
    const stale = await pull(warning.confirmation);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      code: 'history_confirmation_expired',
      error: expect.stringContaining('重新拉取'),
    });
    const current = await (await pull()).json();
    expect(current.history_days).toBe(0);
    expect(await readFile(config, 'utf8')).toBe(local);
    expect(await readdir(dirname(config))).not.toContain('config.json.bak');
    expect(await readWebDavSync(config)).toBeUndefined();
    expect(store.history(root, 10).total).toBe(1);
    expect((await pull(current.confirmation)).status).toBe(200);
    expect(store.history(root, 10).total).toBe(0);
    expect(await readFile(`${config}.bak`, 'utf8')).toBe(local);
  });
  it('reports unconfigured state and rejects push or pull without settings', async () => {
    setEnv({});
    const { config, send } = await consoleFixture();
    await writeFile(config, JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none')));
    expect(await (await send('/api/webdav', 'GET')).json()).toEqual({ configured: false });
    const { revision } = await (await send('/api/state', 'GET')).json();
    const push = await send('/api/webdav', 'POST', { action: 'push', revision });
    expect(push.status).toBe(400);
    expect(await push.json()).toEqual({
      error: '未配置 WebDAV。请设置 MEDIA_API_WEBDAV_URL 等环境变量后重启控制台。',
    });
    const bad = await send('/api/webdav', 'POST', { action: 'sync', revision });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'WebDAV 请求格式无效。' });
  });
  it('pushes, detects remote conflicts, forces uploads and pulls with backup protection', async () => {
    const dav = await davServer({ path: 'sync/config.json' });
    setEnv({
      MEDIA_API_WEBDAV_URL: dav.url,
      MEDIA_API_WEBDAV_PATH: '/sync/config.json',
    });
    const { config, send } = await consoleFixture();
    const first = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(first));
    const status = await (await send('/api/webdav', 'GET')).json();
    expect(status).toEqual({
      configured: true,
      url: dav.url,
      path: 'sync/config.json',
      exists: false,
      etag: null,
      modified: null,
      bytes: null,
      synced: false,
    });
    const state = await (await send('/api/state', 'GET')).json();
    const stale = await send('/api/webdav', 'POST', { action: 'push', revision: 'stale' });
    expect(stale.status).toBe(409);
    const pushed = await send('/api/webdav', 'POST', { action: 'push', revision: state.revision });
    expect(pushed.status).toBe(200);
    const pushedBody = await pushed.json();
    expect(pushedBody.webdav).toMatchObject({
      configured: true,
      exists: true,
      etag: '"v1"',
      synced: true,
    });
    expect(dav.state.text).toBe(await readFile(config, 'utf8'));
    // 其他设备修改远端后，普通上传会被拒绝并返回冲突码；强制上传才覆盖远端。
    const external = { ...first, history_days: 11 };
    dav.state.text = JSON.stringify(external);
    dav.state.etag = '"external"';
    const conflict = await send('/api/webdav', 'POST', {
      action: 'push',
      revision: pushedBody.revision,
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      code: 'webdav_conflict',
      error: 'WebDAV 上的配置已被其他设备修改，请先拉取核对。',
    });
    expect(JSON.parse(dav.state.text ?? '{}')).toEqual(external);
    const forced = await send('/api/webdav', 'POST', {
      action: 'push',
      revision: pushedBody.revision,
      force: true,
    });
    expect(forced.status).toBe(200);
    expect(JSON.parse(dav.state.text ?? '{}')).toEqual(first);
    // 拉取远端新配置：本地被替换，旧配置保留为 .bak，并记录远端 ETag。
    const remote = { ...first, history_days: 7 };
    dav.state.text = JSON.stringify(remote);
    dav.state.etag = '"remote"';
    const pulled = await send('/api/webdav', 'POST', {
      action: 'pull',
      revision: pushedBody.revision,
    });
    expect(pulled.status).toBe(200);
    const pulledBody = await pulled.json();
    expect(pulledBody.config).toEqual(remote);
    expect(pulledBody.webdav).toMatchObject({ exists: true, etag: '"remote"', synced: true });
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(remote);
    expect(JSON.parse(await readFile(`${config}.bak`, 'utf8'))).toEqual(first);
    expect(JSON.parse(await readFile(`${config}.webdav.json`, 'utf8'))).toEqual({
      etag: '"remote"',
      revision: pulledBody.revision,
      url: dav.url,
      path: 'sync/config.json',
    });
    // 无效远端配置、缺失远端文件和过期修订号都会被拒绝，且不修改本地配置。
    dav.state.text = 'not json';
    const invalid = await send('/api/webdav', 'POST', {
      action: 'pull',
      revision: pulledBody.revision,
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'WebDAV 上的配置不是有效的媒体配置。' });
    dav.state.text = null;
    const missing = await send('/api/webdav', 'POST', {
      action: 'pull',
      revision: pulledBody.revision,
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: 'WebDAV 上还没有配置文件。' });
    dav.state.text = JSON.stringify(first);
    dav.state.etag = '"remote"';
    const expired = await send('/api/webdav', 'POST', {
      action: 'pull',
      revision: pushedBody.revision,
    });
    expect(expired.status).toBe(409);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(remote);
  });
  it.each([true, false])('limits the actual UTF-8 bytes before pulling, chunked=%s', async (chunked) => {
    const raw = JSON.stringify(starter('https://example.org/v1', '模型', 'studio', 'none'));
    const aligned = raw + ' '.repeat(CONFIG_LIMIT - Buffer.byteLength(raw));
    const dav = await davServer({ text: aligned, chunked });
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, send } = await consoleFixture();
    await writeFile(config, raw);
    const pull = (revision: string) => send('/api/webdav', 'POST', { action: 'pull', revision });
    const initial = await (await send('/api/state', 'GET')).json();
    const ok = await pull(initial.revision);
    expect(ok.status).toBe(200);
    const current = await ok.json();
    expect(dav.state.requests.filter((req) => req.startsWith('HEAD'))).toHaveLength(1);
    const paths = [config, `${config}.bak`, `${config}.webdav.json`];
    const snapshot = () => Promise.all(paths.map((path) => readFile(path, 'utf8')));
    const before = await snapshot();
    expect(Buffer.byteLength(before[0] ?? '')).toBe(CONFIG_LIMIT);
    dav.state.text = `${aligned} `;
    dav.state.etag = '"oversize"';
    const failed = await pull(current.revision);
    expect(failed.status).toBe(400);
    expect(await failed.json()).toEqual({ error: '配置超过 4 MiB。' });
    expect(await snapshot()).toEqual(before);
    expect((await send('/api/state', 'GET')).status).toBe(200);
  });
  it('requires a known remote baseline and detects local edits, missing files and legacy sync records', async () => {
    const raw = starter('https://example.org/v1', 'one', 'studio', 'none');
    const dav = await davServer({ text: JSON.stringify({ ...raw, history_days: 9 }) });
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, send } = await consoleFixture();
    await writeFile(config, JSON.stringify(raw));
    const get = async () => (await send('/api/webdav', 'GET')).json();
    const push = async (force = false) =>
      send('/api/webdav', 'POST', {
        action: 'push',
        revision: (await (await send('/api/state', 'GET')).json()).revision,
        force,
      });
    expect((await push()).status).toBe(409);
    expect(dav.state.puts).toHaveLength(0);
    await writeWebDavSync(config, { url: dav.url, path: 'config.json', etag: dav.state.etag });
    expect((await get()).synced).toBe(false);
    expect((await push()).status).toBe(409);
    expect((await push(true)).status).toBe(200);
    expect(dav.state.puts[0]?.ifMatch).toBe('"v1"');
    expect((await get()).synced).toBe(true);
    await writeFile(config, JSON.stringify({ ...raw, history_days: 12 }));
    expect((await get()).synced).toBe(false);
    expect((await push()).status).toBe(200);
    expect((await get()).synced).toBe(true);
    dav.state.text = null;
    expect(await get()).toMatchObject({ exists: false, synced: false });
  });
  it('does not treat a missing or weak ETag as proof of synchronization', async () => {
    const text = JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none'));
    const dav = await davServer({ text, noEtag: true });
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, send } = await consoleFixture();
    await writeFile(config, text);
    const { revision } = await (await send('/api/state', 'GET')).json();
    const post = (action: string, force = false) =>
      send('/api/webdav', 'POST', { revision, action, force });
    expect((await (await post('pull')).json()).webdav.synced).toBe(false);
    expect((await post('push')).status).toBe(409);
    expect((await post('push', true)).status).toBe(200);
    expect(dav.state.puts[0]?.ifMatch).toBe('*');
    expect((await post('push')).status).toBe(409);
    const weak = await davServer({ text });
    weak.state.etag = 'W/"1"';
    process.env.MEDIA_API_WEBDAV_URL = weak.url;
    expect((await (await post('pull')).json()).webdav.synced).toBe(false);
    expect((await post('push')).status).toBe(409);
  });
  it('rejects invalid UTF-8 and preserves an unrelated backup during a pull', async () => {
    const text = JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none'));
    const malformed = Buffer.from(text);
    malformed[malformed.indexOf('one')] = 0xff;
    const bad = await davServer({ getBytes: malformed });
    setEnv({ MEDIA_API_WEBDAV_URL: bad.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, send } = await consoleFixture();
    await writeFile(config, text);
    const { revision } = await (await send('/api/state', 'GET')).json();
    const pull = () => send('/api/webdav', 'POST', { revision, action: 'pull' });
    expect(await (await pull()).json()).toEqual({ error: 'WebDAV 上的配置不是有效的媒体配置。' });
    await writeFile(`${config}.bak`, 'unrelated');
    const valid = await davServer({ text: `${text} ` });
    process.env.MEDIA_API_WEBDAV_URL = valid.url;
    expect((await pull()).status).toBe(400);
    expect(await readFile(config, 'utf8')).toBe(text);
    expect(await readFile(`${config}.bak`, 'utf8')).toBe('unrelated');
    expect((await readdir(dirname(config))).sort()).toEqual(['config.json', 'config.json.bak']);
  });
  it.each(['metadata', 'refresh'])('reports a completed PUT despite a failed %s step', async (step) => {
    const text = JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none'));
    const dav = await davServer({ headAfterPut: 503 });
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, send } = await consoleFixture();
    await writeFile(config, text);
    if (step === 'metadata') await mkdir(`${config}.webdav.json`);
    const { revision } = await (await send('/api/state', 'GET')).json();
    const response = await send('/api/webdav', 'POST', { revision, action: 'push' });
    expect(response.status).toBe(200);
    expect((await response.json()).webdav).toMatchObject({
      synced: false,
      error: expect.stringContaining(step === 'metadata' ? '无法保存同步记录' : '503'),
    });
    expect(dav.state.text).toBe(text);
    expect(dav.state.puts).toHaveLength(1);
    expect((await readdir(dirname(config))).filter((file) => file.endsWith('.part'))).toEqual([]);
  });
  it('keeps status readable when the remote is unreachable', async () => {
    const unreachable = await closedUrl();
    setEnv({ MEDIA_API_WEBDAV_URL: unreachable });
    const { send } = await consoleFixture();
    const response = await send('/api/webdav', 'GET');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      configured: true,
      url: unreachable,
      path: 'media-api-mcp-ts-config.json',
      synced: false,
      error: '无法连接 WebDAV 服务。',
    });
  });
});
