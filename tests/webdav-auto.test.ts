import { writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { consoleServer } from '../src/console.js';
import * as consoleState from '../src/console-state.js';
import {
  revision,
  source,
  webdavPull,
  webdavPush,
  webdavStatus,
  withConfigLock,
} from '../src/console-state.js';
import { starter } from '../src/core/config.js';
import { Problem } from '../src/core/errors.js';
import { readWebDavSync } from '../src/core/webdav.js';
import { updateWebdav, webdavForm } from '../src/core/webdav-settings.js';
import { WebDavAutoSync } from '../src/webdav-auto.js';
import { davServer, sandbox } from './support.js';

const initial = starter('https://studio.example/v1', 'image-one', 'studio', 'none');
const v1 = JSON.stringify(initial);
const v2 = JSON.stringify({ ...initial, max_concurrency: 7 });
const v3 = JSON.stringify({ ...initial, max_concurrency: 9 });
async function device(url: string, text?: string, options: Record<string, unknown> = {}) {
  const { config, root } = await sandbox();
  if (text !== undefined) await writeFile(config, text);
  const change = async (patch: Record<string, unknown>) => {
    const { revision } = await webdavForm(config);
    return updateWebdav(config, { url, path: 'config.json', user: '', revision, ...patch }, false);
  };
  await change(options);
  const sync = new WebDavAutoSync(config);
  onTestFinished(() => sync.stop());
  return {
    config,
    root,
    change,
    sync,
    read: () => source(config),
    write: (text: string) => writeFile(config, text),
    upload: async () => webdavPush(config, revision(await source(config))),
    pull: async () => webdavPull(config, revision(await source(config))),
  };
}
async function open({ root, config }: { root: string; config: string }) {
  const { server, url } = await consoleServer(root, 0, config);
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { origin, hash } = new URL(url);
  return async (path: string, method = 'GET', input?: unknown) => {
    const response = await fetch(`${origin}/api/${path}`, {
      method,
      headers: { Authorization: `Bearer ${hash.slice(1)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('WebDAV automatic synchronization', () => {
  it('A publishes an edit with If-Match, B pulls on startup and does not upload its previous copy', async () => {
    const dav = await davServer();
    const a = await device(dav.url, v1);
    const b = await device(dav.url);
    await a.sync.check();
    expect(a.sync.status?.result).toBe('first_upload');
    expect(dav.state.puts).toHaveLength(0);
    await a.upload();
    await b.sync.check();
    expect(b.sync.status?.result).toBe('pulled');
    expect(await b.read()).toBe(v1);
    await a.write(v2);
    await a.sync.check();
    expect(a.sync.status?.result).toBe('push');
    expect(dav.state.text).toBe(v1);
    await a.sync.check('save');
    expect(a.sync.status?.result).toBe('pushed');
    expect(dav.state.puts.at(-1)).toMatchObject({ body: v2, ifMatch: '"v1"' });
    const send = await open(b);
    expect((await send('state')).config.max_concurrency).toBe(7);
    expect(await readFile(`${b.config}.bak`, 'utf8')).toBe(v1);
    expect(await readWebDavSync(b.config)).toMatchObject({
      revision: revision(v2),
      etag: '"v2"',
      last_action: 'pull',
      synced_at: expect.any(Number),
    });
    await b.sync.check();
    expect(b.sync.status?.result).toBe('current');
    expect(dav.state.puts).toHaveLength(2);
  });
  it('creates a new remote only on save and never pulls during a save', async () => {
    const dav = await davServer();
    const b = await device(dav.url, v1);
    await b.sync.reconfigure(await webdavForm(b.config));
    expect(b.sync.status?.result).toBe('first_upload');
    expect(dav.state.puts).toHaveLength(0);
    await b.sync.check('save');
    expect(b.sync.status?.result).toBe('pushed');
    expect(dav.state.puts).toEqual([{ ifNoneMatch: '*', body: v1 }]);
    dav.state.text = v2;
    dav.state.etag = '"v2"';
    await b.sync.check('save');
    expect(b.sync.status?.result).toBe('pull');
    expect(await b.read()).toBe(v1);
    expect(dav.state.text).toBe(v2);
    expect(dav.state.puts).toHaveLength(1);
  });
  it('requires a decision for unrelated copies, simultaneous edits and a missing remote', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url, v2);
    await b.sync.check();
    expect(b.sync.status?.result).toBe('choose');
    expect(await b.read()).toBe(v2);
    await b.pull();
    await b.write(v2);
    dav.state.text = v3;
    dav.state.etag = '"changed"';
    await b.sync.check();
    expect(b.sync.status?.result).toBe('conflict');
    await b.sync.check('save');
    expect(b.sync.status?.result).toBe('conflict');
    expect(await b.read()).toBe(v2);
    expect(dav.state.text).toBe(v3);
    expect((await readWebDavSync(b.config))?.revision).toBe(revision(v1));
    await b.pull();
    await b.sync.check();
    expect(b.sync.status?.result).toBe('current');
    dav.state.text = null;
    await b.sync.check();
    expect(b.sync.status?.result).toBe('first_upload');
    expect(dav.state.puts).toHaveLength(0);
  });
  it('keeps the last profile removed across checks and restarts, but still allows a manual pull', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    const send = await open(b);
    const removed = await send('config', 'DELETE', { profile: 'studio', revision: revision(v1) });
    expect(removed.config).toBeNull();
    await b.sync.check();
    expect(b.sync.status?.result).toBe('local_removed');
    dav.state.text = v2;
    dav.state.etag = '"v2"';
    const reopened = await open(b);
    expect((await reopened('state')).config).toBeNull();
    expect(await readFile(`${b.config}.bak`, 'utf8')).toBe(v1);
    expect(dav.state.puts).toHaveLength(0);
    const pulled = await reopened('webdav', 'POST', { action: 'pull', revision: removed.revision });
    expect(pulled.config.max_concurrency).toBe(7);
    expect(await readFile(`${b.config}.bak`, 'utf8')).toBe(v1);
  });
  it('checks for a backup again under the configuration lock before the first automatic pull', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    dav.server.once('request', () =>
      dav.server.once('request', () => writeFileSync(`${b.config}.bak`, v2)),
    );
    await b.sync.check();
    expect(await b.read()).toBe('');
    expect(await readFile(`${b.config}.bak`, 'utf8')).toBe(v2);
    expect(await readWebDavSync(b.config)).toBeUndefined();
  });
  it('preserves disabled directions and the interval when an older client saves the connection', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url, undefined, {
      auto_push: false,
      auto_pull: false,
      interval_minutes: 42,
    });
    const oldForm = await webdavForm(b.config);
    const next = await updateWebdav(
      b.config,
      {
        revision: oldForm.revision,
        url: dav.url,
        path: 'config.json',
        user: '',
      },
      false,
    );
    expect(next).toEqual(oldForm);
    await b.sync.check();
    expect(dav.state.requests).toHaveLength(0);
  });
  it('uses one switch to disable and re-enable both directions', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url, undefined, { auto_sync: false });
    await b.sync.check();
    expect(b.sync.status).toBeUndefined();
    expect(dav.state.requests).toHaveLength(0);
    const enabled = await b.change({ auto_sync: true });
    expect(enabled).toMatchObject({ auto_pull: true, auto_push: true, auto_sync: true });
    await b.sync.reconfigure(enabled);
    expect(await b.read()).toBe(v1);
    await b.write(v2);
    await b.sync.check('save');
    expect(dav.state.text).toBe(v2);
    await b.sync.reconfigure(await b.change({ auto_sync: false }));
    await b.write(v3);
    const count = dav.state.requests.length;
    await b.sync.check('save');
    expect(dav.state.requests).toHaveLength(count);
    expect(dav.state.text).toBe(v2);
  });
  it('retains the baseline when changing legacy directions and honors both switches', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    const first = await webdavForm(b.config);
    expect(first).toMatchObject({ auto_pull: true, auto_push: true, interval_minutes: 5 });
    await b.pull();
    const updated = await b.change({ auto_push: false, interval_minutes: 2 });
    expect(updated.revision).not.toBe(first.revision);
    expect((await webdavStatus(b.config)).synced).toBe(true);
    await b.write(v2);
    await b.sync.check('save');
    expect(dav.state.puts).toHaveLength(0);
    await b.change({ auto_push: true, auto_pull: false });
    await b.sync.check('save');
    expect(dav.state.text).toBe(v2);
    dav.state.text = v3;
    dav.state.etag = '"third"';
    await b.sync.check();
    expect(await b.read()).toBe(v2);
    await b.change({ auto_push: false });
    const count = dav.state.requests.length;
    await b.sync.check();
    expect(dav.state.requests).toHaveLength(count);
    expect(b.sync.status).toBeUndefined();
    for (const interval_minutes of [0, 1.5, 1441, '10'])
      await expect(b.change({ interval_minutes })).rejects.toThrow();
    expect((await webdavForm(b.config)).interval_minutes).toBe(2);
    await b.change({ auto_pull: true });
    await b.sync.check();
    expect(await b.read()).toBe(v3);
  });
  it('does not overwrite with a missing or weak remote tag, a bad file or unconfirmed history cleanup', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    await b.pull();
    dav.state.text = v2;
    for (const etag of [null, 'W/"v2"']) {
      dav.state.etag = etag;
      await b.sync.check();
      expect(b.sync.status?.result).toBe('unverified');
    }
    dav.state.etag = '"changed"';
    dav.state.text = 'invalid';
    await b.sync.check();
    expect(b.sync.status?.result).toBe('retry');
    dav.state.text = JSON.stringify({ ...initial, history_days: 0 });
    await b.sync.check();
    expect(b.sync.status?.result).toBe('history');
    expect(await b.read()).toBe(v1);
    expect(dav.state.puts).toHaveLength(0);
    await expect(readFile(`${b.config}.bak`)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('rechecks the local revision on download and the remote tag on upload', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    await b.pull();
    dav.state.text = v2;
    dav.state.etag = '"v2"';
    dav.server.once('request', () => writeFileSync(b.config, v3));
    await b.sync.check();
    expect(await b.read()).toBe(v3);
    expect(b.sync.status?.result).toBe('conflict');
    dav.state.etag = '"v1"';
    dav.state.text = v1;
    dav.server.prependOnceListener('request', () =>
      dav.server.prependOnceListener('request', () => {
        dav.state.etag = '"newer"';
        dav.state.text = v2;
      }),
    );
    await b.sync.check('save');
    expect(b.sync.status?.result).toBe('conflict');
    expect(dav.state.puts).toHaveLength(0);
    expect(dav.state.text).toBe(v2);
  });
  it('keeps the last successful sync visible while offline and uploads only once after recovery', async () => {
    const options: { text: string; headStatus?: number } = { text: v1 };
    const dav = await davServer(options);
    const b = await device(dav.url, undefined, { interval_minutes: 1 });
    const baseline = await b.pull();
    await b.write(v2);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    options.headStatus = 503;
    await b.sync.check('save');
    for (const delay of [15000, 30000, 60000]) {
      expect(b.sync.status).toMatchObject({
        result: 'retry',
        retry_at: (b.sync.status?.checked_at ?? 0) + delay,
        remote: { synced: false, last_action: 'pull', synced_at: baseline.synced_at },
      });
      expect(await b.read()).toBe(v2);
      expect(dav.state.text).toBe(v1);
      if (delay === 60000) delete options.headStatus;
      const previous = b.sync.status;
      await vi.advanceTimersByTimeAsync(delay);
      await vi.waitFor(() => expect(b.sync.status).not.toBe(previous));
    }
    expect(b.sync.status?.result).toBe('pushed');
    expect(dav.state.puts).toEqual([{ ifMatch: '"v1"', body: v2 }]);
    await b.sync.check();
    expect(b.sync.status?.result).toBe('current');
  });
  it('keeps a completed manual pull when an earlier background HEAD returns late', async () => {
    const options: { text: string; beforeHead?: () => Promise<void> } = { text: v1 };
    const dav = await davServer(options);
    const b = await device(dav.url, v2);
    await b.sync.check();
    expect(b.sync.status?.result).toBe('choose');
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    options.beforeHead = () => {
      delete options.beforeHead;
      started.resolve();
      return finish.promise;
    };
    const pending = b.sync.check();
    try {
      await started.promise;
      b.sync.manual(await b.pull());
      expect(b.sync.status?.result).toBe('current');
    } finally {
      finish.resolve();
      await pending;
    }
    expect(b.sync.status).toMatchObject({ result: 'current', remote: { last_action: 'pull' } });
    expect(await b.read()).toBe(v1);
    await b.write(v3);
    await b.sync.check('save');
    expect(b.sync.status?.result).toBe('pushed');
  });
  it('reports the new local revision even if the verification HEAD fails after an automatic pull', async () => {
    const options: { text: string; headStatus?: number; beforeGet: () => Promise<void> } = {
      text: v1,
      beforeGet: async () => {
        options.headStatus = 503;
      },
    };
    const dav = await davServer(options);
    const b = await device(dav.url);
    await b.sync.check();
    expect(await b.read()).toBe(v1);
    expect(b.sync.status).toMatchObject({
      result: 'retry',
      remote: { local_revision: revision(v1), last_action: 'pull', error: expect.stringContaining('503') },
    });
  });
  it('cancels a pending retry when a manual transfer succeeds', async () => {
    const opts: { text: string; headStatus?: number } = { text: v1, headStatus: 503 };
    const dav = await davServer(opts);
    const b = await device(dav.url);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await b.sync.check();
    expect(b.sync.status?.result).toBe('retry');
    delete opts.headStatus;
    b.sync.manual(await b.pull());
    expect(b.sync.status?.result).toBe('current');
    const count = dav.state.requests.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dav.state.requests).toHaveLength(count);
    expect(await b.read()).toBe(v1);
  });
  it('aborts a pending download on reconnect and ignores the old result', async () => {
    const downloading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const first = await davServer({
      text: v1,
      beforeGet: () => {
        downloading.resolve();
        return finish.promise;
      },
    });
    const next = await davServer({ text: v2 });
    const b = await device(first.url);
    const run = b.sync.check();
    try {
      await downloading.promise;
      const updated = await b.change({ url: next.url });
      const restarted = b.sync.reconfigure(updated);
      await run;
      await restarted;
      expect(b.sync.status).toMatchObject({
        result: 'pulled',
        connection_revision: updated.revision,
        remote: { url: next.url },
      });
      expect(await b.read()).toBe(v2);
      expect((await readWebDavSync(b.config))?.url).toBe(next.url);
    } finally {
      finish.resolve();
    }
  });
  it('does not hold the config lock during PUT and follows up once with the last saved revision', async () => {
    const uploading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const dav = await davServer({
      text: v1,
      beforePut: () => {
        uploading.resolve();
        return finish.promise;
      },
    });
    const b = await device(dav.url);
    await b.pull();
    await b.write(v2);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const run = b.sync.check('save');
    try {
      await uploading.promise;
      await withConfigLock(b.config, () => b.write(v3));
      b.sync.saved();
      await vi.advanceTimersByTimeAsync(3500);
      expect(dav.state.puts).toHaveLength(0);
    } finally {
      finish.resolve();
    }
    await run;
    expect((await readWebDavSync(b.config))?.revision).toBe(revision(v2));
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(b.sync.status?.result).toBe('pushed'));
    await b.sync.check();
    expect(dav.state.puts).toEqual([
      { ifMatch: '"v1"', body: v2 },
      { ifMatch: '"v2"', body: v3 },
    ]);
    expect(dav.state.text).toBe(v3);
    expect(await b.read()).toBe(v3);
    expect((await readWebDavSync(b.config))?.revision).toBe(revision(v3));
  });
  it('serializes competing services and retries after the other upload has finished', async () => {
    const uploading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const dav = await davServer({
      text: v1,
      beforePut: () => {
        uploading.resolve();
        return finish.promise;
      },
    });
    const b = await device(dav.url);
    await b.pull();
    await b.write(v2);
    const other = new WebDavAutoSync(b.config);
    onTestFinished(() => other.stop());
    const run = b.sync.check('save');
    try {
      await uploading.promise;
      await other.check('save');
      expect(other.status).toMatchObject({ result: 'retry', retry_at: expect.any(Number) });
      expect(dav.state.requests.filter((req) => req.startsWith('PUT'))).toHaveLength(1);
    } finally {
      finish.resolve();
    }
    await run;
    await other.check();
    expect(other.status?.result).toBe('current');
    expect(dav.state.puts).toEqual([{ ifMatch: '"v1"', body: v2 }]);
    await expect(readFile(`${b.config}.webdav.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('retains both copies and the common baseline when a remote writer wins during PUT', async () => {
    const dav = await davServer({
      text: v1,
      beforePut: async () => {
        dav.state.etag = '"elsewhere"';
        dav.state.text = v3;
      },
    });
    const b = await device(dav.url);
    await b.pull();
    const baseline = await readWebDavSync(b.config);
    await b.write(v2);
    await b.sync.check('save');
    expect(b.sync.status?.result).toBe('conflict');
    expect(await b.read()).toBe(v2);
    expect(dav.state.text).toBe(v3);
    expect(await readWebDavSync(b.config)).toEqual(baseline);
    await b.sync.check();
    expect(b.sync.status?.result).toBe('conflict');
    expect(dav.state.requests.filter((req) => req.startsWith('PUT'))).toHaveLength(1);
  });
  it('validates read-only environment preferences and never connects with both directions off', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_URL', dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_PATH', 'config.json');
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PULL', 'false');
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PUSH', '0');
    vi.stubEnv('MEDIA_API_WEBDAV_INTERVAL_MINUTES', '1440');
    expect(await webdavForm(b.config)).toMatchObject({
      source: 'environment',
      auto_pull: false,
      auto_push: false,
      interval_minutes: 1440,
    });
    await b.sync.check();
    expect(b.sync.status).toBeUndefined();
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PULL', 'invalid');
    await expect(webdavForm(b.config)).rejects.toThrow();
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PULL', '1');
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PUSH', 'true');
    for (const minutes of ['0', '1441', '5.5', 'NaN']) {
      vi.stubEnv('MEDIA_API_WEBDAV_INTERVAL_MINUTES', minutes);
      await expect(webdavForm(b.config)).rejects.toThrow();
      await b.sync.check();
    }
    expect(dav.state.requests).toHaveLength(0);
    vi.stubEnv('MEDIA_API_WEBDAV_INTERVAL_MINUTES', '1');
    await b.sync.check();
    expect(await b.read()).toBe(v1);
    await b.write(v2);
    await b.sync.check('save');
    expect(dav.state.text).toBe(v2);
  });
  it('cancels a scheduled upload when a connection is removed', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    await b.sync.check();
    await b.write(v2);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    b.sync.saved();
    const { revision } = await webdavForm(b.config);
    const cleared = await updateWebdav(b.config, { revision }, true);
    await b.sync.reconfigure(cleared);
    const count = dav.state.requests.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(dav.state.requests).toHaveLength(count);
    expect(b.sync.status).toBeUndefined();
    expect(await b.read()).toBe(v2);
  });
  it('gives the unified environment switch precedence over legacy direction settings', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_URL', dav.url);
    vi.stubEnv('MEDIA_API_WEBDAV_PATH', 'config.json');
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PULL', 'true');
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_PUSH', 'false');
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_SYNC', '0');
    await b.sync.check();
    expect(dav.state.requests).toHaveLength(0);
    vi.stubEnv('MEDIA_API_WEBDAV_AUTO_SYNC', 'true');
    await b.sync.check();
    expect(await b.read()).toBe(v1);
    await b.write(v2);
    await b.sync.check('save');
    expect(dav.state.text).toBe(v2);
  });
  it('does not send a queued save to a different connection selected in another process', async () => {
    const first = await davServer({ text: v1 });
    const other = await davServer();
    const b = await device(first.url);
    await b.sync.check();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await b.write(v2);
    b.sync.saved();
    await b.change({ url: other.url });
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(b.sync.status?.result).toBe('conflict'));
    expect(other.state.requests).toHaveLength(0);
    expect(first.state.puts).toHaveLength(0);
  });
  it('does not repeat an encrypted transfer when the passphrase requires attention', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    const status = vi
      .spyOn(consoleState, 'webdavStatus')
      .mockRejectedValueOnce(new Problem('password required', undefined, 'webdav_secret'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await b.sync.check();
    expect(b.sync.status?.result).toBe('secret_error');
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(status).toHaveBeenCalledTimes(1);
    expect(await b.read()).toBe('');
  });
  it('does not auto-bind an existing environment key to a new service even on first pull', async () => {
    const profile = starter('https://studio.example/v1', 'model', 'studio');
    Object.assign(profile.profiles.studio?.auth ?? {}, { key_env: 'WEBDAV_TEST_API_KEY' });
    const dav = await davServer({ text: JSON.stringify(profile) });
    const b = await device(dav.url);
    vi.stubEnv('WEBDAV_TEST_API_KEY', 'local-test-value');
    await b.sync.check();
    expect(b.sync.status?.result).toBe('credentials');
    expect(await b.read()).toBe('');
    expect(JSON.stringify(b.sync.status)).not.toContain('local-test-value');
    await b.pull();
    const original = await b.read();
    dav.state.etag = '"v2"';
    dav.state.text = JSON.stringify({ ...profile, max_concurrency: 13 });
    await b.sync.check();
    expect(b.sync.status?.result).toBe('pulled');
    expect(await readFile(`${b.config}.bak`, 'utf8')).toBe(original);
    const saved = await b.read();
    dav.state.etag = '"v3"';
    dav.state.text = saved.replace('studio.example', 'another.example');
    await b.sync.check();
    expect(b.sync.status?.result).toBe('credentials');
    expect(await b.read()).toBe(saved);
    expect(dav.state.puts).toHaveLength(0);
  });
  it('rejects a different GET version even if the WebDAV server ignores If-Match', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    await b.pull();
    dav.state.etag = '"v2"';
    dav.state.text = v2;
    let condition: string | undefined;
    dav.server.once('request', () =>
      dav.server.once('request', (req) => {
        condition = req.headers['if-match'];
        dav.state.etag = '"v3"';
        dav.state.text = v3;
      }),
    );
    await b.sync.check();
    expect(condition).toBe('"v2"');
    expect(b.sync.status?.result).toBe('conflict');
    expect(await b.read()).toBe(v1);
    expect((await readWebDavSync(b.config))?.etag).toBe('"v1"');
  });
  it('keeps progress reads local and coalesces rapid console saves into one upload after 3 seconds', async () => {
    const dav = await davServer({ text: v1 });
    const b = await device(dav.url);
    const send = await open(b);
    expect(await b.read()).toBe(v1);
    const count = dav.state.requests.length;
    await send('webdav/auto');
    await send('webdav/auto');
    expect(dav.state.requests).toHaveLength(count);
    const save = async (n: number) =>
      send('config', 'PUT', {
        revision: revision(await b.read()),
        config: { ...initial, max_concurrency: n },
      });
    await save(8);
    await save(9);
    expect(dav.state.puts).toHaveLength(0);
    await vi.waitFor(() => expect(dav.state.puts).toHaveLength(1), { timeout: 6000 });
    expect(JSON.parse(dav.state.text ?? '{}')).toMatchObject({ max_concurrency: 9 });
    await vi.waitFor(async () => expect((await send('webdav/auto')).result).toBe('pushed'));
  });
  it('backs off on network errors, pulls when startup succeeds and remains idle thereafter', async () => {
    const opts: { headStatus?: number; text: string } = { headStatus: 503, text: v1 };
    const dav = await davServer(opts);
    const b = await device(dav.url, undefined, { interval_minutes: 1 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await b.sync.check();
    expect(b.sync.status?.result).toBe('retry');
    expect(await b.read()).toBe('');
    delete opts.headStatus;
    await vi.advanceTimersByTimeAsync(15000);
    await vi.waitFor(() => expect(b.sync.status?.result).toBe('pulled'));
    expect(await b.read()).toBe(v1);
    dav.state.text = v2;
    dav.state.etag = '"v2"';
    const count = dav.state.requests.length;
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(dav.state.requests).toHaveLength(count);
    expect(await b.read()).toBe(v1);
  });
  it('stops after three retries and allows another save to resume synchronization', async () => {
    const opts: { text: string; headStatus?: number } = { text: v1 };
    const dav = await davServer(opts);
    const b = await device(dav.url);
    await b.sync.check();
    await b.write(v2);
    opts.headStatus = 503;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const count = dav.state.requests.length;
    await b.sync.check('save');
    for (const delay of [15000, 30000, 60000]) {
      const previous = b.sync.status;
      expect(previous?.result).toBe('retry');
      await vi.advanceTimersByTimeAsync(delay);
      await vi.waitFor(() => expect(b.sync.status).not.toBe(previous));
    }
    expect(b.sync.status?.result).toBe('failed');
    expect(b.sync.status?.retry_at).toBeUndefined();
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(dav.state.requests).toHaveLength(count + 4);
    expect(dav.state.text).toBe(v1);
    expect(await b.read()).toBe(v2);
    delete opts.headStatus;
    b.sync.saved();
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(b.sync.status?.result).toBe('pushed'));
    expect(dav.state.puts).toEqual([{ ifMatch: '"v1"', body: v2 }]);
  });
});
