import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { fail, requireThat, SERVICE } from './errors.js';
import { translate } from './locale.js';
import { defaultPath, type WebDavSettings, webdavInfo, webdavLocation, webdavSettings } from './webdav.js';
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
const stored = preferences.extend({ ...fields, id: z.uuid() });
const remove = z.strictObject({ revision: z.string().length(64) });
const edit = remove.extend({
  ...fields,
  // 编辑时缺省字段沿用已保存的设置，不能套用首次连接的默认值。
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
      auto_pull: process.env.MEDIA_API_WEBDAV_AUTO_PULL,
      auto_push: process.env.MEDIA_API_WEBDAV_AUTO_PUSH,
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
  const target = fingerprint([source, url, path, env?.user ?? user, item?.id]);
  const options = env
    ? envPreferences()
    : preferences.parse({
        auto_pull: item?.auto_pull,
        auto_push: item?.auto_push,
        interval_minutes: item?.interval_minutes,
      });
  const revision = fingerprint([target, options]);
  const form = {
    source,
    url,
    path,
    user,
    revision,
    ...options,
    has_password: env ? env.password !== undefined : !!user,
  };
  return { env, item, form, target };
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
  const { env, item, form, target } = await current(config);
  if (expected !== undefined && form.revision !== expected) changed();
  if (env) return { ...env, connection: env.user ? target : undefined, revision: form.revision };
  if (!item) return undefined;
  return {
    url: item.url,
    path: item.path,
    connection: target,
    revision: form.revision,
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
  const reuse =
    !data.password &&
    item &&
    item.url === location.url &&
    item.path === location.path &&
    item.user === user;
  const options = {
    auto_pull: data.auto_pull ?? form.auto_pull,
    auto_push: data.auto_push ?? form.auto_push,
    interval_minutes: data.interval_minutes ?? form.interval_minutes,
  };
  return { location, user, password, item, reuse, options };
}
export async function testWebdav(config: string, body: unknown) {
  const { location, user, password } = await draft(config, body);
  const result = await webdavInfo({ ...location, ...(user ? { user, password } : {}) });
  return { exists: result.exists };
}

// 由调用方持有配置写锁。先验证新凭据可读，再原子替换连接文件，失败时保留原连接。
export async function updateWebdav(config: string, body: unknown, clear: boolean) {
  const file = settingsPath(config);
  let previous: Local | undefined;
  if (clear) {
    const parsed = remove.safeParse(body);
    requireThat(parsed.success, 'WebDAV 请求格式无效。');
    const { env, item, form } = await current(config);
    if (env || form.revision !== parsed.data.revision) changed();
    if (item) await unlink(file);
    previous = item;
  } else {
    const { location, user, password, item, reuse, options } = await draft(config, body);
    previous = reuse ? undefined : item;
    const next = { ...location, user, ...options, id: reuse && item ? item.id : randomUUID() };
    const tmp = `${file}.${randomUUID()}.part`;
    const entry =
      user && !reuse ? await passwordEntry(config, next).catch(() => fail(unavailable)) : undefined;
    try {
      if (entry && password) {
        await entry.setPassword(password).catch(() => fail(unavailable));
        requireThat((await entry.getPassword().catch(() => null)) === password, unavailable);
      }
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(tmp, file);
    } catch (error) {
      await entry?.deleteCredential().catch(() => undefined);
      throw error;
    } finally {
      await discard(tmp);
    }
  }
  const form = await webdavForm(config);
  if (previous?.user) {
    try {
      await (await passwordEntry(config, previous)).deleteCredential();
    } catch {
      return { ...form, warning: translate('连接已更新，但未能清除系统凭据库中的旧 WebDAV 密码。') };
    }
  }
  return form;
}
