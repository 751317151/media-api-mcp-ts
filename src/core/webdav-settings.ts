import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { fail, requireThat, SERVICE } from './errors.js';
import { translate } from './locale.js';
import { defaultPath, type WebDavSettings, webdavInfo, webdavLocation, webdavSettings } from './webdav.js';
import { type SyncVault, secretError } from './webdav-secrets.js';
import { discard } from './workspace.js';

const fields = {
  url: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .regex(/^[^\r\n\t\\]+$/),
  path: z
    .string()
    .trim()
    .max(512)
    .regex(/^[^\r\n\\]*$/),
  user: z
    .string()
    .trim()
    .max(256)
    .regex(/^[^:\r\n]*$/),
};
const minutes = z.int().min(1).max(1440);
const preferences = z.strictObject({
  auto_pull: z.boolean().default(true),
  auto_push: z.boolean().default(true),
  interval_minutes: minutes.default(5),
});
// 旧版单向设置按原语义读取。新版表单只保存一个开关，不再写入定时间隔。
const stored = preferences.extend({
  ...fields,
  id: z.uuid(),
  auto_sync: z.boolean().optional(),
  sync_secrets: z.boolean().default(false),
});
const remove = z.strictObject({ revision: z.string().length(64) });
const edit = remove.extend({
  ...fields,
  // 编辑时缺省字段沿用已保存的设置，不能套用首次连接的默认值。
  auto_sync: z.boolean().optional(),
  sync_secrets: z.boolean().optional(),
  passphrase: z.string().max(256).optional(),
  auto_pull: z.boolean().optional(),
  auto_push: z.boolean().optional(),
  interval_minutes: minutes.optional(),
  password: z.string().max(4096).optional(),
});
type Local = z.infer<typeof stored>;
const settingsPath = (config: string) => `${config}.webdav-settings.json`;
const fingerprint = (values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
const unavailable = '无法使用系统凭据库。请检查系统权限或使用 WebDAV 环境变量。';

// 凭据按配置、服务地址、文件路径和账号隔离。手动改动连接文件也不能把原密码带到新地址。
async function passwordEntry(config: string, item: Local) {
  const key = fingerprint([resolve(config), item.url, item.path, item.user, item.id]);
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(`${SERVICE}-webdav`, key);
}
async function vaultEntry(config: string, item: Local) {
  const key = fingerprint(['sync', resolve(config), item.url, item.path, item.user, item.id]);
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(`${SERVICE}-webdav-sync`, key);
}
// 临时密码仅绑定到当前进程、配置和连接。使用独立的连接标识隔离同步基线。
const sessions = new Map<string, { target: string; id: string; vault: SyncVault }>();
export function forgetWebdavSession(config: string) {
  sessions.delete(resolve(config));
}
export function makeVault(passphrase: string, password?: string): SyncVault {
  if ([...passphrase.trim()].length < 12 || passphrase.length > 256 || passphrase.includes('\0'))
    secretError('同步密码至少需要 12 个字符。');
  if (passphrase === password) secretError('同步密码不能与 WebDAV 密码相同。');
  return { passphrase, revisionKey: randomBytes(32) };
}
async function readVault(config: string, item: Local): Promise<SyncVault> {
  try {
    const raw = await (await vaultEntry(config, item)).getPassword();
    const [passphrase, revisionKey] = z
      .tuple([z.string().min(12).max(256), z.string().regex(/^[a-f0-9]{64}$/)])
      .parse(JSON.parse(raw ?? ''));
    return { passphrase, revisionKey: Buffer.from(revisionKey, 'hex') };
  } catch {
    secretError('无法读取同步密码，请重新输入并保存。');
  }
}
async function readPassword(config: string, item: Local) {
  const value = await passwordEntry(config, item)
    .then((entry) => entry.getPassword())
    .catch(() => fail(unavailable));
  requireThat(value, '未找到 WebDAV 密码，请重新输入并保存。');
  return value;
}
async function readLocal(config: string): Promise<Local | undefined> {
  const file = settingsPath(config);
  try {
    const info = await lstat(file);
    if (info.isFile() && info.size <= 32 * 1024) {
      const previous = stored.parse(JSON.parse(await readFile(file, 'utf8')));
      return { ...previous, ...webdavLocation(previous.url, previous.path) };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  }
  fail('无法读取本机 WebDAV 设置，请检查配置目录中的 .webdav-settings.json 文件。');
}

function envPreferences() {
  const flag = z
    .enum(['1', '0', 'true', 'false'])
    .transform((v) => v === '1' || v === 'true')
    .optional();
  const result = z
    .object({
      auto_pull: flag,
      auto_push: flag,
      interval_minutes: z.coerce.number().pipe(minutes).optional(),
    })
    .safeParse({
      auto_pull: process.env.MEDIA_API_WEBDAV_AUTO_SYNC ?? process.env.MEDIA_API_WEBDAV_AUTO_PULL,
      auto_push: process.env.MEDIA_API_WEBDAV_AUTO_SYNC ?? process.env.MEDIA_API_WEBDAV_AUTO_PUSH,
      interval_minutes: process.env.MEDIA_API_WEBDAV_INTERVAL_MINUTES,
    });
  requireThat(result.success, '请检查 WebDAV 自动同步开关和检查间隔。');
  return preferences.parse(result.data);
}
// 状态查询只返回表单需要的字段，不读取系统凭据库，也不回传环境变量中的密码。
async function current(config: string) {
  const env = webdavSettings();
  const item = env ? undefined : await readLocal(config);
  const source = env ? 'environment' : item ? 'local' : 'none';
  const url = env?.url ?? item?.url ?? '';
  const path = env?.path ?? item?.path ?? defaultPath;
  const user = item?.user ?? '';
  // 目标标识沿用旧版指纹。只改同步选项会使旧表单过期，但不使同步记录或密码失效。
  const savedTarget = fingerprint([source, url, path, env?.user ?? user, item?.id]);
  const cached = sessions.get(resolve(config));
  if (cached && cached.target !== savedTarget) forgetWebdavSession(config);
  const session = cached?.target === savedTarget ? cached : undefined;
  const target = session?.id ?? savedTarget;
  const options = env
    ? envPreferences()
    : preferences.parse({
        auto_pull: item?.auto_sync ?? item?.auto_pull,
        auto_push: item?.auto_sync ?? item?.auto_push,
        interval_minutes: item?.interval_minutes,
      });
  const sync_secrets = !!session || !!item?.sync_secrets;
  const revision = fingerprint([target, options, sync_secrets]);
  const form = {
    source,
    url,
    path,
    user,
    revision,
    ...options,
    auto_sync: options.auto_pull || options.auto_push,
    legacy_direction:
      options.auto_pull === options.auto_push ? undefined : options.auto_pull ? 'pull' : 'push',
    sync_secrets,
    has_passphrase: sync_secrets,
    temporary: !!session,
    has_password: env ? env.password !== undefined : !!user,
  };
  return { env, item, form, target, session, savedTarget };
}
export async function webdavForm(config: string) {
  return (await current(config)).form;
}
function changed(): never {
  fail('WebDAV 连接设置已变化，请重新载入后再试。', undefined, 'webdav_settings_changed');
}
// 远端请求可能耗时较长。写入前再次校验连接，避免沿用另一窗口已替换的目标。
export async function checkWebdavConnection(config: string, expected?: string) {
  if (expected !== undefined && (await webdavForm(config)).revision !== expected) changed();
}
export async function resolveWebdav(
  config: string,
  expected?: string,
): Promise<WebDavSettings | undefined> {
  const { env, item, form, target, session } = await current(config);
  if (expected !== undefined && form.revision !== expected) changed();
  if (env)
    return {
      ...env,
      environment: true,
      connection: env.user || session ? target : undefined,
      revision: form.revision,
      vault: session?.vault,
    };
  if (!item) return undefined;
  const vault =
    session?.vault ??
    (item.sync_secrets ? await readVault(config, item).catch(() => undefined) : undefined);
  return {
    url: item.url,
    path: item.path,
    connection: target,
    revision: form.revision,
    vault,
    vaultUnavailable: item.sync_secrets && !vault,
    ...(item.user ? { user: item.user, password: await readPassword(config, item) } : {}),
  };
}
async function draft(config: string, body: unknown) {
  const parsed = edit.safeParse(body);
  requireThat(parsed.success, '请检查 WebDAV 地址、文件路径、用户名和密码。');
  const { data } = parsed;
  const { env, item, form } = await current(config);
  if (env || data.revision !== form.revision) changed();
  const location = webdavLocation(data.url, data.path);
  const user = data.user;
  let password = data.password;
  if (user && !password) {
    requireThat(
      item && item.url === location.url && item.path === location.path && item.user === user,
      '首次设置或更改地址、文件路径、用户名时，请输入 WebDAV 密码。',
    );
    password = await readPassword(config, item);
  }
  requireThat(user || !password, '填写 WebDAV 密码时也需要用户名。');
  const same = item && item.url === location.url && item.path === location.path && item.user === user;
  const options = {
    auto_pull: data.auto_sync ?? data.auto_pull ?? form.auto_pull,
    auto_push: data.auto_sync ?? data.auto_push ?? form.auto_push,
    interval_minutes: data.interval_minutes ?? form.interval_minutes,
    sync_secrets: data.sync_secrets ?? form.sync_secrets,
  };
  const keepSession = form.temporary && same && !data.password && !data.passphrase && options.sync_secrets;
  if (keepSession) options.sync_secrets = item.sync_secrets;
  const reuse = !!same && !data.password && !data.passphrase && item?.sync_secrets === options.sync_secrets;
  const unified =
    data.auto_sync !== undefined ||
    (item?.auto_sync !== undefined &&
      data.auto_pull === undefined &&
      data.auto_push === undefined &&
      data.interval_minutes === undefined);
  return {
    location,
    user,
    password,
    item,
    reuse,
    options,
    same,
    unified,
    keepSession,
    passphrase: data.passphrase,
  };
}
export async function testWebdav(config: string, body: unknown) {
  const { location, user, password } = await draft(config, body);
  const result = await webdavInfo({ ...location, ...(user ? { user, password } : {}) });
  return { exists: result.exists };
}

// 只有文件通过认证、配置与凭据清单通过校验后，才会在配置写锁内调用。
export async function acceptWebdavVault(
  config: string,
  expected: string,
  vault: SyncVault,
  remember: boolean,
) {
  const { form, savedTarget, env } = await current(config);
  if (form.revision !== expected || form.source === 'none') changed();
  if (remember) {
    requireThat(!env, '环境变量连接仅支持临时解锁。');
    const { url, path, user, revision } = form;
    return updateWebdav(
      config,
      { url, path, user, revision, sync_secrets: true, passphrase: vault.passphrase },
      false,
    );
  }
  sessions.set(resolve(config), { target: savedTarget, id: randomUUID(), vault });
  return webdavForm(config);
}
// 由调用方持有配置写锁。先验证新凭据可读，再原子替换连接文件，失败时保留原连接。
export async function updateWebdav(config: string, body: unknown, clear: boolean) {
  const file = settingsPath(config);
  let previous: Local | undefined;
  let retain = false;
  if (clear) {
    const parsed = remove.safeParse(body);
    requireThat(parsed.success, 'WebDAV 请求格式无效。');
    const { env, item, form } = await current(config);
    if (env || form.revision !== parsed.data.revision) changed();
    if (item) await unlink(file);
    previous = item;
  } else {
    const { location, user, password, item, reuse, options, same, unified, keepSession, passphrase } =
      await draft(config, body);
    retain = !!keepSession;
    let vault: SyncVault | undefined;
    if (options.sync_secrets && !retain) {
      if (passphrase) {
        vault = makeVault(passphrase, password);
      } else if (same && item?.sync_secrets) vault = await readVault(config, item);
      else secretError('首次启用或更改连接时，请输入独立的同步密码。');
      if (vault.passphrase === password) secretError('同步密码不能与 WebDAV 密码相同。');
    } else if (passphrase) secretError('请先开启加密同步。');
    previous = reuse ? undefined : item;
    const next = { ...location, user, ...options, id: reuse && item ? item.id : randomUUID() };
    const persisted = unified
      ? { ...location, user, id: next.id, auto_sync: options.auto_pull, sync_secrets: options.sync_secrets }
      : next;
    const tmp = `${file}.${randomUUID()}.part`;
    const entry =
      user && !reuse ? await passwordEntry(config, next).catch(() => fail(unavailable)) : undefined;
    const vaultStore =
      vault && !reuse ? await vaultEntry(config, next).catch(() => fail(unavailable)) : undefined;
    try {
      if (vaultStore && vault) {
        const secret = JSON.stringify([vault.passphrase, vault.revisionKey.toString('hex')]);
        await vaultStore.setPassword(secret).catch(() => fail(unavailable));
        requireThat((await vaultStore.getPassword().catch(() => null)) === secret, unavailable);
      }
      if (entry && password) {
        await entry.setPassword(password).catch(() => fail(unavailable));
        requireThat((await entry.getPassword().catch(() => null)) === password, unavailable);
      }
      await writeFile(tmp, `${JSON.stringify(persisted, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(tmp, file);
    } catch (error) {
      await vaultStore?.deleteCredential().catch(() => undefined);
      await entry?.deleteCredential().catch(() => undefined);
      throw error;
    } finally {
      await discard(tmp);
    }
  }
  if (!retain) forgetWebdavSession(config);
  const form = await webdavForm(config);
  let warning = false;
  if (previous?.sync_secrets) {
    try {
      await (await vaultEntry(config, previous)).deleteCredential();
    } catch {
      warning = true;
    }
  }
  if (previous?.user) {
    try {
      await (await passwordEntry(config, previous)).deleteCredential();
    } catch {
      return { ...form, warning: translate('连接已更新，但未能清除系统凭据库中的旧 WebDAV 密码。') };
    }
  }
  if (warning) return { ...form, warning: translate('连接已更新，但未能清除系统凭据库中的旧同步密码。') };
  return form;
}
