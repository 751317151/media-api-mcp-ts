import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 用内存实现替换可选的原生凭据模块，便于在任意平台测试系统凭据库与 DPAPI 分支。
const keyring = vi.hoisted(() => ({
  store: new Map<string, string>(),
  deleted: [] as string[],
  mismatch: false,
}));
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    private readonly id: string;
    constructor(service: string, account: string) {
      this.id = `${service}:${account}`;
    }
    async setPassword(value: string) {
      keyring.store.set(this.id, value);
    }
    async getPassword() {
      if (keyring.mismatch) return 'other';
      return keyring.store.get(this.id);
    }
    async deleteCredential() {
      keyring.deleted.push(this.id);
      keyring.store.delete(this.id);
    }
  },
}));
vi.mock('@primno/dpapi', () => ({
  Dpapi: {
    protectData: (data: Buffer, entropy: Buffer, scope: string) =>
      Buffer.concat([Buffer.from(`${scope}:`), entropy, data]),
    unprotectData: (data: Buffer, entropy: Buffer, scope: string) => {
      const prefix = Buffer.from(`${scope}:`);
      if (!data.subarray(0, prefix.length).equals(prefix)) throw new Error('bad scope');
      if (!data.subarray(prefix.length, prefix.length + entropy.length).equals(entropy))
        throw new Error('bad entropy');
      return data.subarray(prefix.length + entropy.length);
    },
  },
}));

import { forgetProtected, protect, unprotect } from '../src/tasks/protection.js';

const key = randomBytes(32).toString('base64');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  keyring.store.clear();
  keyring.deleted.length = 0;
  keyring.mismatch = false;
});

describe('receipt protection', () => {
  it('round-trips with MEDIA_API_TASK_KEY and rejects tampering or mismatched codes', async () => {
    vi.stubEnv('MEDIA_API_TASK_KEY', key);
    const raw = await protect('code', 'secret');
    expect(raw[0]).toBe(1);
    expect(await unprotect('code', raw)).toBe('secret');
    await expect(unprotect('other', raw)).rejects.toThrow();
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    await expect(unprotect('code', tampered)).rejects.toThrow();
  });
  it('validates the environment key format', async () => {
    for (const value of ['short', '!'.repeat(44), `${key.slice(0, -1)} `]) {
      vi.stubEnv('MEDIA_API_TASK_KEY', value);
      await expect(protect('code', 'secret')).rejects.toThrow(/MEDIA_API_TASK_KEY/);
    }
  });
  it('rejects unknown receipt markers and mismatched keyring accounts', async () => {
    await expect(unprotect('code', Buffer.from([9, 1, 2]))).rejects.toThrow('Invalid receipt.');
    await expect(
      unprotect('code', Buffer.from([3, ...Buffer.from('other-0123456789abcdef0123456789abcdef')])),
    ).rejects.toThrow('Invalid receipt.');
    await expect(unprotect('code', Buffer.from([3]))).rejects.toThrow('Invalid receipt.');
  });
  it('ignores forgetProtected for encrypted payloads and malformed keyring accounts', async () => {
    vi.stubEnv('MEDIA_API_TASK_KEY', key);
    const raw = await protect('code', 'secret');
    await expect(forgetProtected(raw)).resolves.toBeUndefined();
    await expect(forgetProtected(Buffer.from([3]))).resolves.toBeUndefined();
    await expect(
      forgetProtected(Buffer.from([3, ...Buffer.from('not-a-valid-account')])),
    ).resolves.toBeUndefined();
  });
  it('uses the OS keyring on non-Windows platforms and deletes abandoned entries', async () => {
    vi.stubEnv('MEDIA_API_TASK_KEY', '');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const code = 'a'.repeat(32);
    const raw = await protect(code, 'secret');
    expect(raw[0]).toBe(3);
    expect(await unprotect(code, raw)).toBe('secret');
    const account = raw.subarray(1).toString();
    expect(account).toMatch(/^aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-[a-f0-9]{16}$/);
    await forgetProtected(raw);
    expect(keyring.deleted).toEqual([`media-api-mcp-ts-transfers:${account}`]);
    await expect(unprotect(code, raw)).rejects.toThrow('Credential unavailable.');
    // 写入后读取不一致时删除该条目并报错，避免留下无法恢复的凭据。
    keyring.mismatch = true;
    await expect(protect(code, 'secret')).rejects.toThrow('Credential unavailable');
    expect(keyring.deleted).toHaveLength(2);
  });
  it('uses DPAPI on Windows when no environment key is configured', async () => {
    vi.stubEnv('MEDIA_API_TASK_KEY', '');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const raw = await protect('code', 'secret');
    expect(raw[0]).toBe(2);
    expect(await unprotect('code', raw)).toBe('secret');
    await expect(unprotect('other', raw)).rejects.toThrow('bad entropy');
    await expect(forgetProtected(raw)).resolves.toBeUndefined();
  });
});
