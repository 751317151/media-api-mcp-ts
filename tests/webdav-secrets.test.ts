import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  Conflict,
  revision,
  source,
  syncNow,
  webdavPull,
  webdavPush,
  webdavStatus,
  webdavUnlock,
} from '../src/console-state.js';
import { parseConfig, starter } from '../src/core/config.js';
import { readWebDavSync } from '../src/core/webdav.js';
import { localKeys, publishKeys, seal, unseal } from '../src/core/webdav-secrets.js';
import {
  forgetWebdavSession,
  resolveWebdav,
  updateWebdav,
  webdavForm,
} from '../src/core/webdav-settings.js';
import { WebDavAutoSync } from '../src/webdav-auto.js';
import { davServer, sandbox } from './support.js';

const ring = vi.hoisted(() => ({ values: new Map<string, string>(), reject: '', locked: false }));
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(
      public service: string,
      public key: string,
    ) {}
    async getPassword() {
      if (ring.locked) throw Error('locked');
      return ring.values.get(this.key) ?? null;
    }
    async setPassword(value: string) {
      if (ring.reject === this.key) throw Error(value);
      ring.values.set(this.key, value);
    }
    async deleteCredential() {
      return ring.values.delete(this.key);
    }
  },
}));
const passphrase = 'test sync password 2026';
const token = 'test-only-api-token';
const profile = 'studio@https://studio.example/v1';
const config = starter('https://studio.example/v1', 'private-model', 'studio');
const text = `\ufeff${JSON.stringify(config, null, 2)}\n`;
const settings = { path: 'config.json', user: '', auto_sync: true, sync_secrets: true, passphrase };
async function device(url: string, initial?: string, encrypted = true) {
  const { config: path } = await sandbox();
  if (initial) await writeFile(path, initial);
  const save = async (options: Record<string, unknown>) =>
    updateWebdav(
      path,
      { url, user: '', path: 'config.json', revision: (await webdavForm(path)).revision, ...options },
      false,
    );
  const form = await save(encrypted ? settings : { auto_sync: true });
  onTestFinished(() => forgetWebdavSession(path));
  const auto = new WebDavAutoSync(path);
  onTestFinished(() => auto.stop());
  return {
    path,
    form,
    auto,
    save,
    pull: async () => webdavPull(path, revision(await source(path))),
    push: async (force = false) => webdavPush(path, revision(await source(path)), force),
  };
}
beforeEach(() => {
  ring.values.clear();
  ring.reject = '';
  ring.locked = false;
});
afterEach(() => vi.unstubAllEnvs());

it('synchronizes key-only saves and restores them on startup with no secrets in local files or status', async () => {
  const dav = await davServer();
  const a = await device(dav.url, text);
  ring.values.set(profile, token);
  await a.auto.check('save');
  expect(a.auto.status?.result).toBe('pushed');
  const encrypted = dav.state.text ?? '';
  expect(JSON.parse(encrypted).format).toContain('encrypted-v1');
  const prefs = JSON.parse(await readFile(`${a.path}.webdav-settings.json`, 'utf8'));
  expect(prefs.auto_sync).toBe(true);
  for (const removed of ['auto_pull', 'auto_push', 'interval_minutes'])
    expect(prefs).not.toHaveProperty(removed);
  const baseline = await readWebDavSync(a.path);
  expect(baseline?.revision).not.toBe(revision(text));
  const b = await device(dav.url);
  ring.values.delete(profile);
  const beforePull = dav.state.requests.length;
  await b.auto.check();
  expect(dav.state.requests.slice(beforePull).filter((request) => request.startsWith('GET'))).toHaveLength(
    1,
  );
  expect(b.auto.status?.result).toBe('pulled');
  expect(ring.values.get(profile)).toBe(token);
  expect(await source(b.path)).toBe(text);
  expect(await webdavStatus(b.path)).toMatchObject({ synced: true, local_revision: revision(text) });
  const saved = JSON.stringify([
    a.form,
    b.form,
    a.auto.status,
    b.auto.status,
    baseline,
    await readFile(`${a.path}.webdav-settings.json`, 'utf8'),
    encrypted,
  ]);
  for (const value of [passphrase, token, 'private-model', 'studio.example'])
    expect(saved).not.toContain(value);
  const backup = JSON.stringify({ ...config, max_concurrency: 5 });
  await writeFile(`${b.path}.bak`, backup);
  ring.values.set(profile, 'rotated-test-token');
  expect((await webdavStatus(a.path)).plan).toBe('push');
  await a.auto.check('save');
  expect(dav.state.puts).toHaveLength(2);
  expect(dav.state.text).not.toContain('rotated-test-token');
  ring.values.set(profile, token);
  await b.auto.check();
  expect(b.auto.status?.result).toBe('pulled');
  expect(ring.values.get(profile)).toBe('rotated-test-token');
  expect(await readFile(`${b.path}.bak`, 'utf8')).toBe(backup);
  await b.auto.check('save');
  expect(dav.state.puts).toHaveLength(2);
});

it('does not upload environment secrets, WebDAV credentials or an unreferenced OS key', async () => {
  vi.stubEnv('TEST_WEBDAV_MODEL_SECRET', 'test-environment-secret');
  const other = starter('https://other.example/v1', 'm', 'external');
  Object.assign(other.profiles.external?.auth ?? {}, { key_env: 'TEST_WEBDAV_MODEL_SECRET' });
  const cfg = parseConfig({
    ...config,
    profiles: {
      ...config.profiles,
      ...other.profiles,
      ...starter('https://plain.example', 'm', 'plain', 'none').profiles,
    },
  });
  ring.values.set(profile, token);
  ring.values.set('external@https://other.example/v1', 'not-included');
  ring.values.set('plain@https://plain.example', 'not-included');
  expect(await localKeys(cfg)).toEqual([['studio', token]]);
  await expect(publishKeys(cfg, [['external', 'test']], async () => {})).rejects.toMatchObject({
    code: 'webdav_secret',
  });
  await expect(publishKeys(cfg, [['unknown', 'test']], async () => {})).rejects.toMatchObject({
    code: 'webdav_secret',
  });
  await expect(
    publishKeys(
      cfg,
      [
        ['studio', 'a'],
        ['studio', 'b'],
      ],
      async () => {},
    ),
  ).rejects.toMatchObject({ code: 'webdav_secret' });
  ring.locked = true;
  await expect(localKeys(cfg)).rejects.toMatchObject({ code: 'webdav_secret' });
});

it('rejects wrong passwords, modified files, invalid headers and unexpected plaintext without changing local data', async () => {
  const dav = await davServer();
  const a = await device(dav.url, text);
  ring.values.set(profile, token);
  await a.push();
  const original = dav.state.text ?? '';
  const b = await device(dav.url);
  await b.save({ passphrase: 'different long password' });
  ring.values.delete(profile);
  await b.auto.check();
  expect(b.auto.status?.result).toBe('locked');
  expect(b.auto.status?.retry_at).toBeUndefined();
  expect(ring.values.has(profile)).toBe(false);
  expect(await source(b.path)).toBe('');
  await b.save({ passphrase });
  const data = JSON.parse(original);
  for (const bad of [
    text,
    JSON.stringify({ ...data, format: 'unknown' }),
    JSON.stringify({ ...data, iv: '!'.repeat(16) }),
    JSON.stringify({ ...data, tag: Buffer.alloc(16).toString('base64') }),
  ]) {
    dav.state.text = bad;
    await expect(b.pull()).rejects.toMatchObject({ code: 'webdav_secret' });
  }
  expect(await source(b.path)).toBe('');
  expect(await readWebDavSync(b.path)).toBeUndefined();
  expect(ring.values.has(profile)).toBe(false);
  await expect(unseal(undefined, original)).rejects.toMatchObject({ code: 'webdav_locked' });
  const vault = (await resolveWebdav(a.path))?.vault;
  if (!vault) throw Error('no vault');
  const second = await seal(vault, text, [['studio', token]]);
  expect(second).not.toEqual(original);
  expect(await unseal(vault, second)).toEqual({ text, keys: [['studio', token]] });
});

it('requires an independent password and a fresh baseline when changing encryption or connection', async () => {
  const dav = await davServer();
  const a = await device(dav.url, text);
  const saved = await a.save({ auto_sync: false });
  expect(saved).toMatchObject({
    has_passphrase: true,
    auto_sync: false,
    auto_pull: false,
    auto_push: false,
  });
  for (const invalid of [
    { passphrase: '  🔐🔐🔐  ' },
    { user: 'u', password: passphrase, passphrase },
    { path: 'moved.json' },
    { sync_secrets: false, passphrase },
  ]) {
    await expect(a.save(invalid)).rejects.toMatchObject({ code: 'webdav_secret' });
  }
  expect(await webdavForm(a.path)).toEqual(saved);
  expect(ring.values.size).toBe(1);
  ring.values.set(profile, token);
  await syncNow(a.path, revision(text), saved.revision);
  expect(dav.state.puts).toHaveLength(1);
  const rotated = await a.save({ passphrase: 'new test passphrase' });
  expect((await syncNow(a.path, revision(text), rotated.revision)).plan).toBe('locked');
  await expect(a.push()).rejects.toMatchObject({ code: 'webdav_locked' });
  await expect(a.push(true)).rejects.toMatchObject({ code: 'webdav_locked' });
  const disabled = await a.save({ sync_secrets: false });
  expect(disabled.has_passphrase).toBe(false);
  expect([...ring.values.values()]).toEqual([token]);
  await expect(a.pull()).rejects.toMatchObject({ code: 'webdav_locked' });
  await expect(a.push()).rejects.toMatchObject({ code: 'webdav_locked' });
  await expect(a.push(true)).rejects.toMatchObject({ code: 'webdav_locked' });
  expect(dav.state.puts).toHaveLength(1);
  expect(dav.state.text).not.toBe(text);
  await a.save(settings);
  expect((await webdavStatus(a.path)).plan).toBe('choose');
  await updateWebdav(a.path, { revision: (await webdavForm(a.path)).revision }, true);
  expect([...ring.values.values()]).toEqual([token]);
});

async function challenge(path: string, remember = true) {
  const { plan, unlock, local_revision } = await webdavStatus(path);
  expect(plan).toBe('locked');
  if (!unlock) throw Error('missing challenge');
  return {
    id: unlock.id,
    revision: local_revision,
    connection_revision: unlock.connection_revision,
    passphrase,
    remember,
  };
}

it('saves and reopens a four-character passphrase on both devices', async () => {
  const dav = await davServer();
  const a = await device(dav.url, text, false);
  const short = '1234';
  await a.save({ sync_secrets: true, passphrase: short });
  expect((await a.push()).synced).toBe(true);
  const b = await device(dav.url, undefined, false);
  const input = await challenge(b.path);
  await expect(webdavUnlock(b.path, { ...input, passphrase: '123' })).rejects.toMatchObject({
    code: 'webdav_secret',
  });
  const result = await webdavUnlock(b.path, { ...input, passphrase: short });
  expect(result.webdav.synced).toBe(true);
  expect(await source(b.path)).toBe(text);
  forgetWebdavSession(b.path);
  expect((await resolveWebdav(b.path))?.vault?.passphrase).toBe(short);
});

it('A encrypts a file, B pauses, retries safely and remembers the verified passphrase across restarts', async () => {
  const dav = await davServer();
  const a = await device(dav.url, text);
  ring.values.set(profile, token);
  await a.push();
  ring.values.delete(profile);
  const b = await device(dav.url, undefined, false);
  await b.auto.check();
  expect(b.auto.status).toMatchObject({ result: 'locked', remote: { plan: 'locked' } });
  const input = await challenge(b.path);
  const before = new Map(ring.values);
  const count = dav.state.requests.length;
  b.auto.saved();
  await b.auto.check('save');
  expect(dav.state.requests).toHaveLength(count);
  await expect(
    webdavUnlock(b.path, { ...input, passphrase: 'an incorrect sync password' }),
  ).rejects.toMatchObject({ code: 'webdav_secret' });
  expect(ring.values).toEqual(before);
  expect(await source(b.path)).toBe('');
  expect(await webdavForm(b.path)).toEqual(b.form);
  expect(await readWebDavSync(b.path)).toBeUndefined();
  const result = await webdavUnlock(b.path, input);
  expect(result.form).toMatchObject({ sync_secrets: true, temporary: false });
  expect(result.webdav).toMatchObject({ plan: 'current', synced: true });
  expect(ring.values.get(profile)).toBe(token);
  expect(await source(b.path)).toBe(text);
  expect(dav.state.puts).toHaveLength(1);
  const publicValues = JSON.stringify([
    b.auto.status,
    result,
    await readFile(`${b.path}.webdav-settings.json`, 'utf8'),
    await readWebDavSync(b.path),
  ]);
  for (const secret of [passphrase, token]) expect(publicValues).not.toContain(secret);
  const reopened = new WebDavAutoSync(b.path);
  onTestFinished(() => reopened.stop());
  await reopened.check();
  expect(reopened.status?.result).toBe('current');
  await writeFile(b.path, `${text} `);
  await reopened.check('save');
  expect(reopened.status?.result).toBe('pushed');
  expect(dav.state.puts.at(-1)?.ifMatch).toBe('"v1"');
  expect(dav.state.text).not.toContain(token);
});

it.each(['choose', 'conflict', 'pull', 'local_removed'])(
  'preserves the original %s decision when unlocking after a plain connection',
  async (plan) => {
    const dav = await davServer();
    const local = `${text} `;
    const b = await device(dav.url, local, false);
    if (plan === 'pull' || plan === 'conflict') await b.push();
    if (plan === 'conflict') await writeFile(b.path, `${local} `);
    if (plan === 'local_removed') {
      const { rename } = await import('node:fs/promises');
      await rename(b.path, `${b.path}.bak`);
    }
    const a = await device(dav.url, text);
    await a.push(true);
    const before = await source(b.path);
    const encrypted = dav.state.text;
    const count = dav.state.puts.length;
    await b.auto.check('save');
    expect(b.auto.status?.result).toBe('locked');
    if (before)
      for (const force of [false, true])
        await expect(b.push(force)).rejects.toMatchObject({ code: 'webdav_locked' });
    const input = await challenge(b.path, false);
    const entries = new Map(ring.values);
    const result = await webdavUnlock(b.path, input);
    expect(result.webdav.plan).toBe(plan === 'pull' ? 'current' : plan);
    expect(result.form).toMatchObject({ temporary: true, sync_secrets: true });
    expect(ring.values).toEqual(entries);
    expect(await source(b.path)).toBe(plan === 'pull' ? text : before);
    if (plan === 'pull' || plan === 'local_removed')
      expect(await readFile(`${b.path}.bak`, 'utf8')).toBe(local);
    expect(dav.state.text).toBe(encrypted);
    expect(dav.state.puts).toHaveLength(count);
    expect((await b.save({ auto_sync: false, sync_secrets: true })).temporary).toBe(true);
    expect(ring.values).toEqual(entries);
    forgetWebdavSession(b.path);
    expect((await webdavForm(b.path)).sync_secrets).toBe(false);
    expect((await webdavStatus(b.path)).plan).toBe('locked');
  },
);

it('rejects stale challenges and validates credentials before persisting anything', async () => {
  const dav = await davServer();
  const a = await device(dav.url, text);
  await a.push();
  const b = await device(dav.url, undefined, false);
  const input = await challenge(b.path);
  const before = new Map(ring.values);
  dav.state.etag = '"new"';
  await expect(webdavUnlock(b.path, input)).rejects.toMatchObject({ code: 'webdav_conflict' });
  const vault = (await resolveWebdav(a.path))?.vault;
  if (!vault) throw Error('no vault');
  dav.state.text = await seal(vault, text, [['unknown', token]]);
  await expect(webdavUnlock(b.path, await challenge(b.path))).rejects.toMatchObject({
    code: 'webdav_secret',
  });
  dav.state.text = await seal(vault, text, []);
  const next = await challenge(b.path);
  await writeFile(b.path, text);
  await expect(webdavUnlock(b.path, next)).rejects.toBeInstanceOf(Conflict);
  await b.save({ auto_sync: false });
  await expect(webdavUnlock(b.path, next)).rejects.toMatchObject({ code: 'webdav_settings_changed' });
  expect(ring.values).toEqual(before);
  expect((await webdavForm(b.path)).sync_secrets).toBe(false);
});

it('keeps history and existing keys untouched until reviewed, including temporary environment connections', async () => {
  const dav = await davServer();
  const a = await device(dav.url, JSON.stringify({ ...config, history_days: 0 }));
  ring.values.set(profile, token);
  await a.push();
  ring.values.set(profile, 'existing-local-token');
  const b = await device(dav.url, undefined, false);
  const unlocked = await webdavUnlock(b.path, await challenge(b.path));
  expect(unlocked.webdav.review).toBe('credentials');
  await b.auto.check();
  expect(b.auto.status?.result).toBe('credentials');
  await expect(syncNow(b.path, revision(''))).rejects.toMatchObject({ code: 'webdav_credentials' });
  expect(ring.values.get(profile)).toBe('existing-local-token');
  expect(await source(b.path)).toBe('');
  ring.values.delete(profile);
  const c = await device(dav.url, undefined, false);
  vi.stubEnv('MEDIA_API_WEBDAV_URL', dav.url);
  vi.stubEnv('MEDIA_API_WEBDAV_PATH', 'config.json');
  const input = await challenge(c.path);
  await expect(webdavUnlock(c.path, input)).rejects.toThrow('环境变量');
  const first = await webdavUnlock(c.path, { ...input, remember: false });
  expect(first.webdav.review).toBe('history');
  expect(await source(c.path)).toBe('');
  await expect(c.pull()).rejects.toMatchObject({ days: 0 });
  expect(ring.values.has(profile)).toBe(false);
});

it('rolls back every changed key if another key or the configuration fails to publish', async () => {
  const second = starter('https://other.example', 'other', 'other');
  const cfg = parseConfig({ ...config, profiles: { ...config.profiles, ...second.profiles } });
  const keys: [string, string][] = [
    ['studio', token],
    ['other', 'secret-b'],
  ];
  ring.values.set(profile, 'old');
  ring.reject = 'other@https://other.example';
  const commit = vi.fn(async () => {
    throw new Conflict();
  });
  await expect(publishKeys(cfg, keys, commit)).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  expect([...ring.values.values()]).toEqual(['old']);
  ring.reject = '';
  await expect(publishKeys(cfg, keys, commit)).rejects.toBeInstanceOf(Conflict);
  expect([...ring.values.values()]).toEqual(['old']);
});

it('detects two-sided changes even when only the local key changed and never overwrites a newer key', async () => {
  const dav = await davServer();
  const a = await device(dav.url, text);
  ring.values.set(profile, token);
  await a.push();
  dav.state.etag = '"remote-change"';
  const info = await webdavStatus(a.path);
  expect(info.plan).toBe('pull');
  ring.values.set(profile, 'changed-locally');
  await expect(
    webdavPull(a.path, revision(text), undefined, a.form.revision, {
      signal: new AbortController().signal,
      etag: info.etag ?? null,
      sync_revision: info.sync_revision,
    }),
  ).rejects.toBeInstanceOf(Conflict);
  expect((await syncNow(a.path, revision(text), a.form.revision)).plan).toBe('conflict');
  expect(ring.values.get(profile)).toBe('changed-locally');
  expect(dav.state.puts).toHaveLength(1);
});
