import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, starter } from '../src/core/config.js';

// 用内存 Map 模拟系统凭据库，避免测试写入真实操作系统凭据。
const vault = new Map<string, string>();
let behavior: 'ok' | 'mismatch' | 'throw' = 'ok';
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(
      private readonly service: string,
      private readonly account: string,
    ) {}
    private get id() {
      return `${this.service}|${this.account}`;
    }
    async getPassword() {
      if (behavior === 'throw') throw new Error('unavailable');
      if (behavior === 'mismatch') return 'other';
      return vault.get(this.id) ?? null;
    }
    async setPassword(value: string) {
      if (behavior === 'throw') throw new Error('unavailable');
      vault.set(this.id, value);
    }
    async deleteCredential() {
      vault.delete(this.id);
    }
  },
}));

const { authHeaders, credential, publishWithSecret, setSecret } = await import(
  '../src/core/credentials.js'
);

function profile() {
  const parsed = parseConfig(starter('https://example.org', 'image')).profiles.default;
  if (!parsed) throw Error('missing profile');
  return parsed;
}

beforeEach(() => {
  vault.clear();
  behavior = 'ok';
});

describe('OS credential helpers', () => {
  it('stores and reads secrets through the OS credential store', async () => {
    const p = profile();
    await setSecret('default', p, 'secret-1');
    expect(await authHeaders('default', p)).toEqual({ Authorization: 'Bearer secret-1' });
    p.auth.type = 'header';
    p.auth.header = 'X-API-Key';
    expect(await authHeaders('default', p)).toEqual({ 'X-API-Key': 'secret-1' });
    expect((await credential('default', p)).constructor.name).toBe('AsyncEntry');
  });
  it('reports readback mismatches and unavailable stores', async () => {
    const p = profile();
    behavior = 'mismatch';
    await expect(setSecret('default', p, 'secret-1')).rejects.toThrow(/credential store/i);
    behavior = 'throw';
    await expect(setSecret('default', p, 'secret-1')).rejects.toThrow(/credential store/i);
    await expect(authHeaders('default', p)).rejects.toThrow(/OS credentials/i);
    behavior = 'ok';
    vault.clear();
    await expect(authHeaders('default', p)).rejects.toThrow(/Missing or invalid API key/i);
  });
  it('publishes a new or replaced key and keeps the previous value on failure', async () => {
    const p = profile();
    await publishWithSecret('default', p, 'first', async () => {});
    expect(await authHeaders('default', p)).toEqual({ Authorization: 'Bearer first' });
    // 相同密钥不重复写入。
    const publish = vi.fn(async () => {});
    await publishWithSecret('default', p, 'first', publish);
    expect(publish).toHaveBeenCalledTimes(1);
    await expect(
      publishWithSecret('default', p, 'second', async () => {
        throw new Error('publish failed');
      }),
    ).rejects.toThrow('publish failed');
    expect(await authHeaders('default', p)).toEqual({ Authorization: 'Bearer first' });
    await publishWithSecret('default', p, 'second', async () => {});
    expect(await authHeaders('default', p)).toEqual({ Authorization: 'Bearer second' });
  });
  it('deletes a newly stored key when publishing fails and rejects profiles without a key store', async () => {
    const p = profile();
    await expect(
      publishWithSecret('default', p, 'new', async () => {
        throw new Error('publish failed');
      }),
    ).rejects.toThrow('publish failed');
    expect(vault.size).toBe(0);
    const none = parseConfig(starter('https://example.org', 'image', 'studio', 'none')).profiles.studio;
    if (!none) throw Error('missing profile');
    await expect(publishWithSecret('studio', none, 'new', async () => {})).rejects.toThrow(
      '此接口未使用系统凭据库。',
    );
    p.auth.key_env = 'SOME_KEY';
    await expect(publishWithSecret('default', p, 'new', async () => {})).rejects.toThrow(
      '此接口未使用系统凭据库。',
    );
  });
  it('reports an unverifiable restore when the store fails after publishing', async () => {
    const p = profile();
    await publishWithSecret('default', p, 'first', async () => {});
    await expect(
      publishWithSecret('default', p, 'second', async () => {
        behavior = 'throw';
        throw new Error('publish failed');
      }),
    ).rejects.toThrow(/无法确认密钥/);
  });
});
