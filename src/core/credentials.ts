import type { Profile } from './config.js';
import { fail, requireThat, SERVICE } from './errors.js';

export function checkSecret(value: string | null | undefined) {
  requireThat(
    value && /^[!-~]{1,4096}$/.test(value),
    'Missing or invalid API key. Use set-key or the configured environment variable.',
  );
  return value;
}
export async function credential(name: string, profile: Pick<Profile, 'base_url'>) {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(SERVICE, `${name}@${profile.base_url.replace(/\/+$/, '')}`);
}
export async function setSecret(name: string, profile: Profile, value: string) {
  requireThat(
    profile.auth.type !== 'none' && !profile.auth.key_env,
    'This profile does not use the OS credential store.',
  );
  checkSecret(value);
  try {
    const entry = await credential(name, profile);
    await entry.setPassword(value);
    if ((await entry.getPassword()) !== value) fail('Credential readback failed.');
  } catch {
    fail('No usable credential store. Configure auth.key_env instead.');
  }
}
/** Keep a console save reversible until the matching configuration is published. */
export async function publishWithSecret(
  name: string,
  profile: Profile,
  value: string,
  publish: () => Promise<void>,
) {
  requireThat(profile.auth.type !== 'none' && !profile.auth.key_env, '此接口未使用系统凭据库。');
  checkSecret(value);
  const unavailable = '系统凭据库不可用，配置未保存。请检查系统权限或改用环境变量。';
  const entry = await credential(name, profile).catch(() => fail(unavailable));
  const old = await entry.getPassword().catch(() => fail(unavailable));
  if (old === value) return publish();
  let stored = false;
  try {
    await entry.setPassword(value);
    stored = (await entry.getPassword()) === value;
    if (!stored) fail(unavailable);
    await publish();
  } catch (error) {
    try {
      // Only revert our own write. Another process may have replaced it since.
      if ((await entry.getPassword()) === value) {
        if (old === null) await entry.deleteCredential();
        else await entry.setPassword(old);
        if ((await entry.getPassword()) !== old) fail(unavailable);
      }
    } catch {
      fail('配置未保存，无法确认密钥是否已还原。请检查系统凭据库。');
    }
    if (!stored) fail(unavailable);
    throw error;
  }
}
export async function authHeaders(
  name: string,
  profile: Pick<Profile, 'base_url' | 'auth'>,
  temporaryKey?: string,
): Promise<Record<string, string>> {
  const { type, key_env, header } = profile.auth;
  if (type === 'none') return {};
  let value: string | null | undefined;
  try {
    value =
      temporaryKey ??
      (key_env ? process.env[key_env] : await (await credential(name, profile)).getPassword());
  } catch {
    fail('Cannot access OS credentials. Configure auth.key_env instead.');
  }
  const secret = checkSecret(value);
  return type === 'bearer' ? { Authorization: `Bearer ${secret}` } : { [header]: secret };
}
