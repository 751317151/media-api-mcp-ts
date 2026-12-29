import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { consoleServer } from '../src/console.js';
import { starter } from '../src/core/config.js';
import { sandbox } from './support.js';

const vault = vi.hoisted(() => ({
  items: new Map<string, string>(),
  fail: false,
  afterWrite: undefined as undefined | (() => Promise<void>),
}));
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(
      public service: string,
      public id: string,
    ) {}
    async getPassword() {
      return vault.items.get(this.id) ?? null;
    }
    async setPassword(s: string) {
      if (vault.fail) throw Error(s);
      vault.items.set(this.id, s);
      await vault.afterWrite?.();
    }
    async deleteCredential() {
      return vault.items.delete(this.id);
    }
  },
}));

async function fixture() {
  const { root, config } = await sandbox();
  const { url, server } = await consoleServer(root, 0, config);
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { origin, hash } = new URL(url);
  const headers = {
    Authorization: `Bearer ${hash.slice(1)}`,
    Origin: origin,
    'Content-Type': 'application/json',
  };
  const state = async () => (await fetch(`${origin}/api/state`, { headers })).json();
  const send = (input: unknown, method = 'PUT') =>
    fetch(`${origin}/api/config`, { method, headers, body: JSON.stringify(input) });
  const { revision } = await state();
  const cfg = starter('https://studio.example/v1/', 'model', 'studio');
  const credential = { profile: 'studio', secret: 'example-test-only-key' };
  return { config, state, send, credential, revision, cfg };
}

describe('local write-only credential input', () => {
  beforeEach(() => {
    vault.items.clear();
    vault.fail = false;
    vault.afterWrite = undefined;
  });
  it('stores a key in the OS keyring, keeps backups and responses free of key material, and permits rotation', async () => {
    const { config, state, send, credential, revision, cfg } = await fixture();
    const response = await send({ config: cfg, credential, revision });
    expect(response.status).toBe(200);
    expect(vault.items.get('studio@https://studio.example/v1')).toBe(credential.secret);
    const next = await response.json();
    expect(next.models[0].configured).toBe(true);
    expect(JSON.stringify(next)).not.toContain(credential.secret);
    expect((await send({ config: cfg, revision: next.revision })).status).toBe(200);
    expect([...vault.items.values()]).toEqual([credential.secret]);
    const changed = { ...credential, secret: 'new-example-key' };
    expect((await send({ config: cfg, credential: changed, revision: next.revision })).status).toBe(200);
    expect([...vault.items.values()]).toEqual([changed.secret]);
    for (const value of [
      JSON.stringify(await state()),
      await readFile(config, 'utf8'),
      await readFile(`${config}.bak`, 'utf8'),
    ]) {
      expect(value).not.toContain(credential.secret);
      expect(value).not.toContain(changed.secret);
    }
  });
  it('rejects an orphan, malformed key, environment variable or unauthenticated profile before saving', async () => {
    const { config, send, credential, revision, cfg } = await fixture();
    for (const pair of [
      { config: cfg, credential: { ...credential, profile: 'missing' } },
      { config: cfg, credential: { ...credential, secret: 'bad key' } },
      { config: cfg, credential: { ...credential, secret: 42 } },
      { config: starter('https://studio.example', 'model', 'studio', 'none'), credential },
      {
        config: {
          ...cfg,
          profiles: { studio: { ...cfg.profiles.studio, auth: { type: 'bearer', key_env: 'DEMO_KEY' } } },
        },
        credential,
      },
    ]) {
      const response = await send({ ...pair, revision });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(credential.secret);
    }
    expect(existsSync(config)).toBe(false);
    expect(vault.items.size).toBe(0);
  });
  it('leaves the file and previous credential in place on conflicts and storage failure', async () => {
    const { config, state, send, credential, revision, cfg } = await fixture();
    await writeFile(config, JSON.stringify(cfg));
    const key = 'studio@https://studio.example/v1';
    vault.items.set(key, 'old');
    expect((await send({ config: cfg, credential, revision })).status).toBe(409);
    expect(vault.items.get(key)).toBe('old');
    const next = await state();
    vault.fail = true;
    const error = await send({ config: { ...cfg, history_days: 12 }, credential, revision: next.revision });
    expect(error.status).toBe(400);
    expect(await error.text()).not.toContain(credential.secret);
    expect(vault.items.get(key)).toBe('old');
    expect(await readFile(config, 'utf8')).toBe(JSON.stringify(cfg));
    expect(existsSync(`${config}.lock`)).toBe(false);
  });
  it('restores prior credentials when publishing loses a concurrent edit', async () => {
    const { config, send, credential, revision, cfg } = await fixture();
    const key = 'studio@https://studio.example/v1';
    vault.items.set(key, 'old');
    vault.afterWrite = async () => {
      vault.afterWrite = undefined;
      await writeFile(config, JSON.stringify(cfg));
    };
    expect((await send({ config: cfg, credential, revision })).status).toBe(409);
    expect(vault.items.get(key)).toBe('old');
  });
  it('removes the last profile only on explicit matching request and preserves the recoverable backup', async () => {
    const { config, state, send, credential, revision, cfg } = await fixture();
    const first = await (await send({ config: cfg, credential, revision })).json();
    expect((await send({ revision: first.revision, profile: 'wrong' }, 'DELETE')).status).toBe(400);
    expect((await send({ revision, profile: 'studio' }, 'DELETE')).status).toBe(409);
    expect((await send({ revision: first.revision, profile: 'studio' }, 'DELETE')).status).toBe(200);
    expect(existsSync(config)).toBe(false);
    expect((await state()).config).toBeNull();
    expect(JSON.parse(await readFile(`${config}.bak`, 'utf8'))).toEqual(cfg);
    expect([...vault.items.values()]).toEqual([credential.secret]);
  });
});
