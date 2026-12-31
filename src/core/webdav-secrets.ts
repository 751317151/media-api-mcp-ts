import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt } from 'node:crypto';
import { z } from 'zod';
import { CONFIG_LIMIT, type Config } from './config.js';
import { checkSecret, credential, publishWithSecret } from './credentials.js';
import { fail, MiB } from './errors.js';

// 同步密码与本机修订校验密钥仅保存在凭据库。校验密钥无需跨设备共享。
export type SyncVault = { passphrase: string; revisionKey: Buffer };
type Keys = [name: string, value: string][];
const format = 'media-api-mcp-ts/encrypted-v1';
const envelope = z.strictObject({
  format: z.literal(format),
  salt: z.string().length(24),
  iv: z.string().length(16),
  tag: z.string().length(24),
  data: z.string(),
});
const invalid = '无法解密 WebDAV 文件，请检查同步密码、加密设置和远端文件。';
export function secretError(message: string): never {
  fail(message, undefined, 'webdav_secret');
}
// 算法和成本固定在版本中，不从远端输入读取资源参数。
function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * MiB }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}
function decode(value: string, length?: number) {
  const bytes = Buffer.from(value, 'base64');
  if ((length !== undefined && bytes.length !== length) || bytes.toString('base64') !== value)
    secretError(invalid);
  return bytes;
}
function eligible(cfg: Config, name: string) {
  const profile = Object.hasOwn(cfg.profiles, name) ? cfg.profiles[name] : undefined;
  return profile && profile.auth.type !== 'none' && !profile.auth.key_env ? profile : undefined;
}
export async function localKeys(cfg: Config): Promise<Keys> {
  const keys: Keys = [];
  try {
    for (const name of Object.keys(cfg.profiles).sort()) {
      const profile = eligible(cfg, name);
      if (!profile) continue;
      const value = await (await credential(name, profile)).getPassword();
      if (value !== null) keys.push([name, checkSecret(value)]);
    }
    return keys;
  } catch {
    secretError('无法读取本机 API 密钥，已暂停加密同步。');
  }
}
export function syncRevision(vault: SyncVault, revision: string, keys: Keys) {
  return createHmac('sha256', vault.revisionKey)
    .update(revision)
    .update(JSON.stringify(keys))
    .digest('hex');
}
// 凭据与原始配置字节一起认证，保留排版和 BOM。
export async function seal(vault: SyncVault, text: string, keys: Keys) {
  const config = Buffer.from(text);
  const secrets = Buffer.from(JSON.stringify(keys));
  if (config.length > CONFIG_LIMIT || secrets.length > MiB)
    secretError('配置或 API 密钥超过加密同步大小限制。');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(config.length);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await derive(vault.passphrase, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(format));
    const data = Buffer.concat([
      cipher.update(header),
      cipher.update(config),
      cipher.update(secrets),
      cipher.final(),
    ]);
    return JSON.stringify({
      format,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    });
  } finally {
    key.fill(0);
    secrets.fill(0);
  }
}
// 先识别封装，再决定是否需要密码。损坏或未知版本的加密文件也不能按普通配置覆盖。
export function encryptedFile(raw: string) {
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return typeof parsed?.format === 'string' && parsed.format.startsWith('media-api-mcp-ts/encrypted-');
  } catch {
    return false;
  }
}
export function locked(): never {
  fail('远端配置已加密，请在控制台解锁后再同步。', undefined, 'webdav_locked');
}
export async function unseal(
  vault: SyncVault | undefined,
  raw: string,
): Promise<{ text: string; keys: Keys }> {
  if (!vault) {
    if (encryptedFile(raw)) locked();
    return { text: raw, keys: [] };
  }
  try {
    const item = envelope.parse(JSON.parse(raw));
    const salt = decode(item.salt, 16);
    const iv = decode(item.iv, 12);
    const tag = decode(item.tag, 16);
    const data = decode(item.data);
    const key = await derive(vault.passphrase, salt);
    let plain: Buffer;
    try {
      const cipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(format));
      cipher.setAuthTag(tag);
      plain = Buffer.concat([cipher.update(data), cipher.final()]);
    } finally {
      key.fill(0);
    }
    try {
      const size = plain.readUInt32BE(0);
      if (size > CONFIG_LIMIT || plain.length - 4 - size > MiB) secretError(invalid);
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const text = decoder.decode(plain.subarray(4, 4 + size));
      const keys = z
        .array(z.tuple([z.string(), z.string()]))
        .parse(JSON.parse(decoder.decode(plain.subarray(4 + size))));
      return { text, keys };
    } finally {
      plain.fill(0);
    }
  } catch {
    secretError(invalid);
  }
}

// 在写入任何凭据前检查完整列表。嵌套已有事务，发布失败时按逆序恢复每个密钥。
export function validateKeys(cfg: Config, keys: Keys) {
  const names = new Set<string>();
  return keys.map(([name, value]) => {
    const profile = eligible(cfg, name);
    if (!profile || names.has(name)) secretError(invalid);
    names.add(name);
    return { name, profile, value: checkSecret(value) };
  });
}
export async function publishKeys(cfg: Config, keys: Keys, publish: () => Promise<void>) {
  const commit = validateKeys(cfg, keys).reduceRight<() => Promise<void>>(
    (next, entry) => () => publishWithSecret(entry.name, entry.profile, entry.value, next),
    publish,
  );
  await commit();
}
