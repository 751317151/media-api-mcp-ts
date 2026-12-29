import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { requireThat, SERVICE } from '../core/errors.js';

// Optional headless mode. An environment key is never copied to disk or to tool results.
function keyFrom(value: string) {
  const key = Buffer.from(value, 'base64');
  requireThat(
    key.length === 32 && key.toString('base64') === value,
    'MEDIA_API_TASK_KEY must be 32 random bytes encoded as Base64.',
  );
  return key;
}
async function osEntry(account: string) {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(`${SERVICE}-transfers`, account);
}
export async function protect(code: string, text: string): Promise<Buffer> {
  const data = Buffer.from(text);
  const entropy = Buffer.from(code);
  if (process.env.MEDIA_API_TASK_KEY) {
    const key = keyFrom(process.env.MEDIA_API_TASK_KEY);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(entropy);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), encrypted]);
  }
  if (process.platform === 'win32') {
    const { Dpapi } = await import('@primno/dpapi');
    return Buffer.concat([Buffer.from([2]), Dpapi.protectData(data, entropy, 'CurrentUser')]);
  }
  // A credential per revision avoids losing an existing checkpoint on an interrupted SQL update.
  const account = `${code}-${randomBytes(8).toString('hex')}`;
  const entry = await osEntry(account);
  await entry.setPassword(text);
  if ((await entry.getPassword()) !== text) {
    await entry.deleteCredential();
    throw new Error('Credential unavailable');
  }
  return Buffer.concat([Buffer.from([3]), Buffer.from(account)]);
}
export async function unprotect(code: string, raw: Uint8Array) {
  const data = Buffer.from(raw);
  const entropy = Buffer.from(code);
  if (data[0] === 1) {
    const key = keyFrom(process.env.MEDIA_API_TASK_KEY ?? '');
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(1, 13));
    cipher.setAAD(entropy);
    cipher.setAuthTag(data.subarray(13, 29));
    return Buffer.concat([cipher.update(data.subarray(29)), cipher.final()]).toString('utf8');
  }
  if (data[0] === 2) {
    const { Dpapi } = await import('@primno/dpapi');
    return Buffer.from(Dpapi.unprotectData(data.subarray(1), entropy, 'CurrentUser')).toString('utf8');
  }
  const account = data.subarray(1).toString();
  requireThat(data[0] === 3 && account.startsWith(`${code}-`), 'Invalid receipt.');
  const value = await (await osEntry(account)).getPassword();
  requireThat(value, 'Credential unavailable.');
  return value;
}
export async function forgetProtected(raw: Uint8Array) {
  if (raw[0] !== 3) return;
  const id = Buffer.from(raw).subarray(1).toString();
  if (/^[a-f0-9]{32}-[a-f0-9]{16}$/.test(id)) await (await osEntry(id)).deleteCredential();
}
