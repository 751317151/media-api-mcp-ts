import { writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { consoleServer } from '../src/console.js';
import { webdavStatus } from '../src/console-state.js';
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
  // 这些用例只测试手动操作，避免启动时的自动拉取影响独立的请求计数。
  vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PULL', '0');
  vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PUSH', '0');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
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
    const modified = 'Fri, 01 Jan 2027 03:14:32 GMT';
    const dav = await davServer({
      text: JSON.stringify({ ...cfg, history_days: 7 }),
      noEtag: true,
      getModified: modified,
    });
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, root, send } = await consoleFixture();
    await writeFile(config, local);
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    const { revision } = await (await send('/api/state', 'GET')).json();
    const pull = (confirm_history?: string) =>
      send('/api/webdav', 'POST', { action: 'pull', revision, force: true, confirm_history });
    expect(await (await send('/api/webdav?review=1', 'GET')).json()).toMatchObject({
      modified,
      remote_revision: expect.any(String),
    });
    const first = await pull();
    expect(first.status).toBe(409);
    const warning = await first.json();
    expect(warning).toMatchObject({
      code: 'history_confirmation',
      history_days: 7,
      modified,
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
      error: '未配置 WebDAV。请在系统设置中保存连接，或设置 MEDIA_API_WEBDAV_URL。',
    });
    expect((await send('/api/webdav', 'POST', { action: 'sync', revision })).status).toBe(400);
    const bad = await send('/api/webdav', 'POST', { action: 'unknown', revision });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'WebDAV 请求格式无效。' });
  });
  it('reports the actual direction of Sync now separately from the last successful transfer', async () => {
    const dav = await davServer();
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, send } = await consoleFixture();
    const local = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(local));
    const sync = async () => {
      const { revision } = await (await send('/api/state', 'GET')).json();
      const response = await send('/api/webdav', 'POST', { action: 'sync', revision });
      expect(response.status).toBe(200);
      return (await response.json()).webdav;
    };
    expect(await sync()).toMatchObject({ transferred: 'push', synced: true });
    const current = await sync();
    expect(current).toMatchObject({ last_action: 'push', plan: 'current' });
    expect(current).not.toHaveProperty('transferred');
    dav.state.text = JSON.stringify({ ...local, max_concurrency: 9 });
    dav.state.etag = '"changed"';
    expect(await sync()).toMatchObject({ transferred: 'pull', synced: true });
    expect(await readFile(config, 'utf8')).toBe(dav.state.text);
    await writeFile(config, JSON.stringify(local));
    dav.state.etag = '"another-change"';
    const conflict = await sync();
    expect(conflict).toMatchObject({ plan: 'conflict', last_action: 'pull' });
    expect(conflict).not.toHaveProperty('transferred');
    expect(await readFile(config, 'utf8')).toBe(JSON.stringify(local));
    expect(dav.state.puts).toHaveLength(1);
  });
  it('uses a valid backup time from either HEAD or GET and rechecks a synced file before confirmation', async () => {
    const text = JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none'));
    const modified = 'Fri, 01 Jan 2027 03:14:32 GMT';
    const options = { text, headModified: modified, getModified: 'invalid' };
    const dav = await davServer(options);
    setEnv({ MEDIA_API_WEBDAV_URL: dav.url, MEDIA_API_WEBDAV_PATH: 'config.json' });
    const { config, send } = await consoleFixture();
    await writeFile(config, text);
    const review = async () => (await send('/api/webdav?review=1', 'GET')).json();
    const first = await review();
    expect(first.modified).toBe(modified);
    const pull = await send('/api/webdav', 'POST', {
      action: 'pull',
      revision: first.local_revision,
      remote_revision: first.remote_revision,
    });
    expect(pull.status).toBe(200);
    const count = dav.state.requests.length;
    expect(await review()).toMatchObject({ modified, synced: true });
    expect(dav.state.requests.slice(count)).toEqual(['HEAD /config.json']);
    options.headModified = '0';
    options.getModified = 'Fri, 01 Jan 2027 03:15:12 GMT';
    expect(await review()).toMatchObject({ modified: options.getModified, synced: true });
    expect(dav.state.requests.slice(-2)).toEqual(['HEAD /config.json', 'GET /config.json']);
    options.getModified = '0';
    expect((await review()).modified).toBeNull();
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
      plan: 'first_upload',
      local_revision: expect.any(String),
      exists: false,
      etag: null,
      modified: null,
      bytes: null,
      synced: false,
    });
    const state = await (await send('/api/state', 'GET')).json();
    const absent = await (await send('/api/webdav?review=1', 'GET')).json();
    expect(absent).toMatchObject({ exists: false, remote_revision: expect.any(String) });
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
    const appeared = await send('/api/webdav', 'POST', {
      action: 'push',
      revision: state.revision,
      remote_revision: absent.remote_revision,
      force: true,
    });
    expect(appeared.status).toBe(409);
    expect(await appeared.json()).toMatchObject({ code: 'webdav_review_expired' });
    expect(dav.state.puts).toHaveLength(1);
    const reviewed = await (await send('/api/webdav?review=1', 'GET')).json();
    expect(reviewed.remote_revision).toMatch(/^[0-9a-f]{64}$/);
    // 其他设备修改远端后，普通上传会被拒绝并返回冲突码；强制上传才覆盖远端。
    const external = { ...first, history_days: 11 };
    dav.state.text = JSON.stringify(external);
    dav.state.etag = '"external"';
    for (const action of ['pull', 'push']) {
      const changed = await send('/api/webdav', 'POST', {
        action,
        revision: pushedBody.revision,
        force: true,
        remote_revision: reviewed.remote_revision,
      });
      expect(changed.status).toBe(409);
      expect(await changed.json()).toMatchObject({ code: 'webdav_review_expired' });
    }
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(first);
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
      synced_at: expect.any(Number),
      last_action: 'pull',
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
    const { remote_revision } = await (await send('/api/webdav?review=1', 'GET')).json();
    const reviewed = (action: string) => send('/api/webdav', 'POST', { revision, action, remote_revision });
    expect(await (await reviewed('push')).json()).toMatchObject({ code: 'webdav_unverified' });
    dav.state.text = `${text}\n`;
    expect(await (await reviewed('pull')).json()).toMatchObject({ code: 'webdav_review_expired' });
    dav.state.text = text;
    expect((await reviewed('pull')).status).toBe(200);
    expect((await (await post('pull')).json()).webdav.synced).toBe(false);
    expect((await post('push')).status).toBe(409);
    expect(await (await post('push', true)).json()).toMatchObject({ code: 'webdav_unverified' });
    expect(dav.state.puts).toHaveLength(0);
    expect((await post('push')).status).toBe(409);
    const weak = await davServer({ text });
    weak.state.etag = 'W/"1"';
    process.env.MEDIA_API_WEBDAV_URL = weak.url;
    expect((await post('push', true)).status).toBe(409);
    expect(weak.state.puts).toHaveLength(0);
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
      local_revision: revision,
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

const vault = vi.hoisted(() => ({
  values: new Map<string, string>(),
  fail: false,
  missing: false,
  undeletable: false,
}));
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(
      public service: string,
      public key: string,
    ) {}
    async getPassword() {
      return vault.missing ? null : (vault.values.get(this.key) ?? null);
    }
    async setPassword(value: string) {
      if (vault.fail) throw Error(value);
      vault.values.set(this.key, value);
    }
    async deleteCredential() {
      if (vault.undeletable) throw Error('vault locked');
      return vault.values.delete(this.key);
    }
  },
}));

describe('WebDAV connection form', () => {
  const endpoint = '/api/webdav/settings';
  beforeEach(() => {
    setEnv({});
    vault.values.clear();
    vault.fail = false;
    vault.missing = false;
    vault.undeletable = false;
  });
  it('tests without saving, persists outside config, reuses the password only for the same target and clears it', async () => {
    const password = 'private test value';
    const dav = await davServer({ auth: `Basic ${Buffer.from(`user:${password}`).toString('base64')}` });
    const { config, send } = await consoleFixture();
    const get = async () => (await send(endpoint, 'GET')).json();
    const initial = await get();
    expect(initial).toMatchObject({
      source: 'none',
      url: '',
      path: 'media-api-mcp-ts-config.json',
      user: '',
      has_password: false,
    });
    const draft = {
      url: `${dav.url}/`,
      path: '/config.json',
      auto_pull: false,
      auto_push: false,
      user: 'user',
      password,
      revision: initial.revision,
    };
    const test = await send('/api/webdav/test', 'POST', draft);
    expect(await test.json()).toMatchObject({ exists: false });
    expect(await get()).toEqual(initial);
    expect(vault.values.size).toBe(0);
    expect(dav.state.requests).toEqual(['HEAD /config.json']);
    const saved = await (await send(endpoint, 'PUT', draft)).json();
    expect(saved).toMatchObject({
      source: 'local',
      url: dav.url,
      path: 'config.json',
      user: 'user',
      has_password: true,
    });
    expect(saved.revision).not.toBe(initial.revision);
    expect(await get()).toEqual(saved);
    expect([...vault.values.values()]).toEqual([password]);
    expect(JSON.stringify(saved)).not.toContain(password);
    expect(await readFile(`${config}.webdav-settings.json`, 'utf8')).not.toContain(password);
    expect((await (await send('/api/state', 'GET')).json()).config).toBeNull();
    expect((await send(endpoint, 'PUT', draft)).status).toBe(409);
    const reuse = { ...draft, revision: saved.revision, password: '' };
    expect((await send('/api/webdav/test', 'POST', reuse)).status).toBe(200);
    for (const changed of [{ url: `${dav.url}/other` }, { user: 'someone' }, { path: 'other.json' }]) {
      expect((await send('/api/webdav/test', 'POST', { ...reuse, ...changed })).status).toBe(400);
      expect((await send(endpoint, 'PUT', { ...reuse, ...changed })).status).toBe(400);
    }
    expect(dav.state.requests).toHaveLength(2);
    const text = JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none'));
    await writeFile(config, text);
    const { revision } = await (await send('/api/state', 'GET')).json();
    const push = (connection_revision: string) =>
      send('/api/webdav', 'POST', { action: 'push', revision, connection_revision });
    expect((await push(initial.revision)).status).toBe(409);
    expect((await push(saved.revision)).status).toBe(200);
    expect(dav.state.text).toBe(text);
    expect(await readFile(`${config}.webdav.json`, 'utf8')).not.toContain(password);
    expect(await webdavStatus(config)).toMatchObject({ synced: true });
    const rotated = await (await send(endpoint, 'PUT', { ...reuse, password: 'replacement' })).json();
    expect([...vault.values.values()]).toEqual(['replacement']);
    expect((await send(endpoint, 'DELETE', { revision: saved.revision })).status).toBe(409);
    expect((await send(endpoint, 'DELETE', { revision: rotated.revision })).status).toBe(200);
    expect(vault.values.size).toBe(0);
    expect(await get()).toEqual(initial);
    expect(await readFile(config, 'utf8')).toBe(text);
    expect(await webdavStatus(config)).toEqual({ configured: false });
  });
  it.each(['push', 'pull'])(
    'stops an in-flight %s if another console changes the connection',
    async (action) => {
      const local = JSON.stringify(starter('https://local.example/v1', 'one', 'studio', 'none'));
      const remote = JSON.stringify(starter('https://remote.example/v1', 'two', 'studio', 'none'));
      const dav = await davServer({ text: remote });
      const { config, send } = await consoleFixture();
      const initial = await (await send(endpoint, 'GET')).json();
      const saved = await (
        await send(endpoint, 'PUT', {
          revision: initial.revision,
          url: dav.url,
          user: '',
          path: 'config.json',
          auto_pull: false,
          auto_push: false,
        })
      ).json();
      await writeFile(config, local);
      const file = `${config}.webdav-settings.json`;
      const current = JSON.parse(await readFile(file, 'utf8'));
      const { revision } = await (await send('/api/state', 'GET')).json();
      dav.server.once('request', () =>
        writeFileSync(file, JSON.stringify({ ...current, path: 'another.json' })),
      );
      const response = await send('/api/webdav', 'POST', {
        action,
        revision,
        connection_revision: saved.revision,
        force: true,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'webdav_settings_changed' });
      expect(await readFile(config, 'utf8')).toBe(local);
      expect(dav.state.text).toBe(remote);
      expect(dav.state.puts).toHaveLength(0);
      expect(await readWebDavSync(config)).toBeUndefined();
    },
  );
  it('keeps the last usable password when readback fails and warns if removing old credentials fails', async () => {
    const { config, send } = await consoleFixture();
    const dav = await davServer();
    const get = async () => (await send(endpoint, 'GET')).json();
    const draft = {
      url: dav.url,
      path: 'config.json',
      user: 'person',
      auto_pull: false,
      auto_push: false,
      password: 'before',
      revision: (await get()).revision,
    };
    const saved = await (await send(endpoint, 'PUT', draft)).json();
    vault.missing = true;
    const failure = await send(
      endpoint,
      'PUT',
      { ...draft, password: 'after', revision: saved.revision },
      'en',
    );
    expect(failure.status).toBe(400);
    expect((await failure.json()).error).toMatch(/credential store/);
    expect(await get()).toEqual(saved);
    expect([...vault.values.values()]).toEqual(['before']);
    vault.missing = false;
    expect(await webdavStatus(config)).toMatchObject({ configured: true, exists: false });
    vault.undeletable = true;
    const warning = await (await send(endpoint, 'DELETE', { revision: saved.revision }, 'en')).json();
    expect(warning.source).toBe('none');
    expect(warning.warning).toMatch(/could not be removed/);
  });
  it('rejects a manually retargeted account and preserves an unreadable local settings file', async () => {
    const dav = await davServer();
    const { config, send } = await consoleFixture();
    const initial = await (await send(endpoint, 'GET')).json();
    const draft = {
      url: dav.url,
      user: 'one',
      auto_pull: false,
      auto_push: false,
      password: 'private',
      path: 'config.json',
      revision: initial.revision,
    };
    expect((await send(endpoint, 'PUT', draft)).status).toBe(200);
    const file = `${config}.webdav-settings.json`;
    const original = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...original, url: `${dav.url}/elsewhere` }));
    const invalid = await send('/api/webdav', 'GET', undefined, 'en');
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toMatch(/password not found/i);
    expect(dav.state.requests).toEqual([]);
    await writeFile(file, '{');
    expect((await send(endpoint, 'GET')).status).toBe(400);
    expect((await send(endpoint, 'PUT', draft)).status).toBe(400);
    expect(await readFile(file, 'utf8')).toBe('{');
  });
  it('accepts anonymous local settings, validates input and never falls back to plain text', async () => {
    const dav = await davServer();
    const { config, send } = await consoleFixture();
    const read = async () => (await send(endpoint, 'GET')).json();
    const draft = {
      url: dav.url,
      path: '',
      user: '',
      revision: (await read()).revision,
      auto_pull: false,
      auto_push: false,
    };
    for (const bad of [
      { url: '' },
      { url: 'http://example.org' },
      { url: 'https://user:pw@example.org' },
      { path: '../nested' },
      { user: 'a:b', password: 'secret' },
      { password: 'alone' },
      { extra: true },
    ])
      expect((await send(endpoint, 'PUT', { ...draft, ...bad })).status).toBe(400);
    const saved = await (await send(endpoint, 'PUT', draft)).json();
    expect(saved).toMatchObject({
      source: 'local',
      path: 'media-api-mcp-ts-config.json',
      has_password: false,
    });
    vault.fail = true;
    const failed = await send(endpoint, 'PUT', {
      ...draft,
      revision: saved.revision,
      user: 'u',
      password: 'secret-value',
    });
    expect(failed.status).toBe(400);
    expect(await failed.text()).not.toContain('secret-value');
    expect(await read()).toEqual(saved);
    expect(await readFile(`${config}.webdav-settings.json`, 'utf8')).not.toContain('secret-value');
    expect(dav.state.requests).toHaveLength(0);
    setEnv({
      MEDIA_API_WEBDAV_URL: `${dav.url}/via-env`,
      MEDIA_API_WEBDAV_USER: 'env-user',
      MEDIA_API_WEBDAV_PASSWORD: 'env-pass',
    });
    const environment = await read();
    expect(environment).toMatchObject({
      source: 'environment',
      url: `${dav.url}/via-env`,
      has_password: true,
    });
    expect(JSON.stringify(environment)).not.toContain('env-pass');
    expect((await send(endpoint, 'PUT', { ...draft, revision: environment.revision })).status).toBe(409);
    expect((await send(endpoint, 'DELETE', { revision: environment.revision })).status).toBe(409);
    expect(
      (await send('/api/webdav/test', 'POST', { ...draft, revision: environment.revision })).status,
    ).toBe(409);
  });
});
