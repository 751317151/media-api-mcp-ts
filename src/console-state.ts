import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { dirname } from 'node:path';
import { z } from 'zod';
import { CONFIG_LIMIT, type Config, loadConfig, parseConfig, readConfigText } from './core/config.js';
import { publishWithSecret } from './core/credentials.js';
import { fail, requireThat, safeError, VERSION } from './core/errors.js';
import { ACTIVITY_PAGE_SIZE } from './core/limits.js';
import { localize } from './core/locale.js';
import {
  readWebDavSync,
  type WebDavSettings,
  type WebDavSync,
  webdavGet,
  webdavInfo,
  webdavPut,
  webdavSettings,
  writeWebDavSync,
} from './core/webdav.js';
import { discard } from './core/workspace.js';
import { readTasks, type TaskFilter, taskPage } from './tasks/directory.js';
import { usageReport } from './tasks/limits.js';
import { historyWithAssets } from './tasks/provenance.js';
import { discover } from './tasks/session.js';
import { alive, readStore, TaskStore, taskPath } from './tasks/store.js';
import { activeRequests } from './tasks/submissions.js';

export const revision = (text: string) => createHash('sha256').update(text).digest('hex');
export class Conflict extends Error {}
// 配置锁仍被其他进程持有，或锁文件残留但暂时无法确认持有者已退出。
export class LockBusy extends Conflict {
  constructor(readonly lockPath: string) {
    super();
  }
}

async function optionalSource(path: string) {
  try {
    return await readConfigText(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}
export async function source(path: string) {
  return (await optionalSource(path)) ?? '';
}
// 控制台可能长时间运行且不新建任务会话；状态查询时按配置限频清理过期回执与历史。
const sweptAt = new Map<string, number>();
function sweepExpired(path: string, cfg: ActivitySettings) {
  const now = Date.now();
  if (now - (sweptAt.get(path) ?? 0) < 60_000) return;
  if (!existsSync(taskPath(path))) {
    sweptAt.set(path, now);
    return;
  }
  const store = new TaskStore(path);
  try {
    store.sweep(cfg.history_days);
    sweptAt.set(path, now);
  } finally {
    store.close();
  }
}
// 读取上一份配置备份的摘要，供控制台显示是否存在可恢复的备份。
async function backupInfo(path: string) {
  try {
    const info = await lstat(`${path}.bak`);
    if (!info.isFile()) return null;
    return {
      path: `${path}.bak`,
      revision: revision(await source(`${path}.bak`)),
      bytes: info.size,
      modified: info.mtimeMs,
    };
  } catch {
    return null;
  }
}
export type ActivityQuery = { status?: TaskFilter; offset?: number; history_offset?: number };
type ActivitySettings = Pick<Config, 'history_days' | 'budget'>;
// 只保留最近一个修订号的预算和保留天数。每次重读磁盘，外部修改也会立即失效。
let cachedSettings: { revision: string; settings: ActivitySettings } | undefined;
function readConsoleConfig(text: string, rev: string) {
  let original: unknown;
  try {
    original = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    fail('打开控制台前请检查本地配置 JSON。');
  }
  const cfg = parseConfig(original);
  const settings = { history_days: cfg.history_days, budget: cfg.budget };
  cachedSettings = { revision: rev, settings };
  return { original, cfg, settings };
}

function activitySnapshot(
  root: string,
  path: string,
  cfg: ActivitySettings | undefined,
  query?: ActivityQuery,
) {
  if (cfg) {
    try {
      sweepExpired(path, cfg);
    } catch {
      // 清理失败不影响只读查询，下次查询时重试。
    }
  }
  return readStore(path, (store) => {
    store?.db.exec('BEGIN');
    try {
      const current = {
        active_requests: activeRequests(store, root),
        usage: cfg?.budget ? usageReport(cfg.budget, store) : undefined,
      };
      if (!query) {
        const tasks = cfg ? readTasks(store, root, { limit: Number.MAX_SAFE_INTEGER }).items : [];
        return { ...current, tasks, receipts: tasks.map((task) => task.task_id).reverse() };
      }
      const offset = query.history_offset ?? 0;
      const history =
        cfg?.history_days && store
          ? store.history(root, ACTIVITY_PAGE_SIZE, cfg.history_days, offset)
          : { items: [], total: 0, priced: 0, estimated_usd: 0 };
      return {
        ...current,
        ...taskPage(store, root, query.status ?? 'all', query.offset ?? 0, ACTIVITY_PAGE_SIZE),
        history: { ...history, offset },
      };
    } finally {
      store?.db.exec('COMMIT');
    }
  });
}

// 不带分页参数的完整状态仍为旧客户端保留原有回执列表和已核验的历史结果。
export async function state(root: string, path: string, query?: ActivityQuery) {
  const text = await source(path);
  const rev = revision(text);
  const config = text ? readConsoleConfig(text, rev) : undefined;
  const current = activitySnapshot(root, path, config?.settings, query);
  return {
    root,
    config_path: path,
    revision: rev,
    version: VERSION,
    credential_input: true,
    request_scope: revision(JSON.stringify([path, root])),
    backup: await backupInfo(path),
    config: config?.original ?? null,
    models: config ? (await discover(config.cfg, {})).models : [],
    ...current,
    history:
      'history' in current
        ? current.history
        : config
          ? await historyWithAssets(path, root, config.cfg, 100)
          : { items: [], total: 0, priced: 0, estimated_usd: 0 },
  };
}

export async function activity(root: string, path: string, query: ActivityQuery = {}) {
  const text = await source(path);
  const rev = revision(text);
  const cfg = !text
    ? undefined
    : cachedSettings?.revision === rev
      ? cachedSettings.settings
      : readConsoleConfig(text, rev).settings;
  return { revision: rev, ...activitySnapshot(root, path, cfg, query) };
}
const writeInput = z.strictObject({
  revision: z.string(),
  config: z.unknown(),
  credential: z.strictObject({ profile: z.string(), secret: z.string() }).optional(),
});
const removeInput = z.strictObject({ revision: z.string(), profile: z.string() });
export async function consoleInput(req: IncomingMessage, limit: number): Promise<unknown> {
  requireThat(req.headers['content-type']?.startsWith('application/json'), '请求须为 JSON。');
  const chunks = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    requireThat(length <= limit, '请求内容过大。');
    chunks.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail('请求内容不是有效的 JSON。');
  }
}
// 读取锁内容判断是否陈旧：空内容可能是持有者刚创建、尚未写入 PID，只有超过宽限期才清理，
// 避免误删其他进程正在使用的锁。锁文件已消失时返回 'gone'，由调用方重试。
async function staleLock(lockPath: string): Promise<boolean | 'gone'> {
  let text: string;
  try {
    text = await readFile(lockPath, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : false;
  }
  const trimmed = text.trim();
  if (trimmed) {
    const pid = Number(trimmed);
    return Number.isInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid);
  }
  const info = await lstat(lockPath).catch(() => null);
  return !!info && Date.now() - info.mtimeMs > 60_000;
}
// 获取配置写锁：仅清理已退出进程遗留的陈旧锁并重试一次，其余冲突报 409。
async function acquireConfigLock(lockPath: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await open(lockPath, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const stale = await staleLock(lockPath);
      if (stale === 'gone') continue;
      if (attempt === 0 && stale) {
        await discard(lockPath).catch(() => undefined);
        continue;
      }
      throw new LockBusy(lockPath);
    }
  }
  throw new LockBusy(lockPath);
}
const restoreInput = z.strictObject({ revision: z.string() });
// 在配置写锁内读取当前配置并执行写入流程；锁文件写入 PID，结束时清理临时锁。
async function withConfigLock<T>(path: string, run: (prev: string) => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const lock = await acquireConfigLock(lockPath);
  try {
    await lock.writeFile(String(process.pid));
    return await run(await source(path));
  } finally {
    await lock.close();
    await discard(lockPath);
  }
}
async function validateExistingBackup(path: string) {
  const prior = await optionalSource(`${path}.bak`);
  if (prior === undefined) return;
  try {
    parseConfig(JSON.parse(prior.replace(/^\uFEFF/, '')));
  } catch {
    fail('已有的 .bak 文件不是媒体配置，请先移走再保存。');
  }
}
// 暂存成功前由本函数负责清理，避免备份写入失败后遗留文件。
async function stageConfig(path: string, prev: string, next: string) {
  requireThat(Buffer.byteLength(next) <= CONFIG_LIMIT, '配置超过 4 MiB。');
  await validateExistingBackup(path);
  const tmp = `${path}.${randomUUID()}.part`;
  const backup = `${tmp}.bak`;
  try {
    await writeFile(tmp, next, { mode: 0o600, flag: 'wx' });
    if (prev) await writeFile(backup, prev, { mode: 0o600, flag: 'wx' });
    return { tmp, backup };
  } catch (error) {
    await discard(tmp);
    await discard(backup);
    throw error;
  }
}
// 原子发布临时文件并把上一份配置换存为 .bak；没有旧配置时用硬链接避免覆盖并发写入。
async function publishConfig(path: string, prev: string, staged: { tmp: string; backup: string }) {
  if (prev) {
    if ((await source(path)) !== prev) throw new Conflict();
    await rename(staged.backup, `${path}.bak`);
    if ((await source(path)) !== prev) throw new Conflict();
    await rename(staged.tmp, path);
  } else {
    await link(staged.tmp, path).catch((e) => {
      if (e.code === 'EEXIST') throw new Conflict();
      throw e;
    });
    await discard(`${path}.bak`);
  }
}
// 关闭历史保留时清理该配置下所有项目的提交记录。
function pruneHistory(path: string, cfg: Config) {
  if (!cfg.history_days && existsSync(taskPath(path))) {
    const store = new TaskStore(path);
    try {
      store.pruneHistory(0);
    } finally {
      store.close();
    }
  }
}
// 在锁内校验修订号后替换整个配置，用于备份恢复与 WebDAV 拉取。
async function replaceConfig(path: string, next: string, cfg: Config, expected: string) {
  await withConfigLock(path, async (prev) => {
    if (expected !== revision(prev)) throw new Conflict();
    const staged = await stageConfig(path, prev, next);
    try {
      await publishConfig(path, prev, staged);
      pruneHistory(path, cfg);
    } finally {
      await discard(staged.tmp);
      await discard(staged.backup);
    }
  });
}
// 从上一份备份恢复配置：写前校验备份、沿用配置锁与修订号保护，并把当前配置换回 .bak 以便再次回退。
export async function restore(req: IncomingMessage, path: string) {
  const parsed = restoreInput.safeParse(await consoleInput(req, 4096));
  requireThat(parsed.success, '恢复请求格式无效。');
  const backupPath = `${path}.bak`;
  const backup = await source(backupPath);
  requireThat(backup, '备份文件不存在或不是有效的媒体配置。');
  let cfg: Config;
  try {
    cfg = parseConfig(JSON.parse(backup.replace(/^\uFEFF/, '')));
  } catch {
    fail('备份文件不存在或不是有效的媒体配置。');
  }
  await replaceConfig(path, backup, cfg, parsed.data.revision);
}
export type WebDavStatus = {
  configured: boolean;
  url?: string;
  path?: string;
  exists?: boolean;
  etag?: string | null;
  modified?: string | null;
  bytes?: number | null;
  synced?: boolean;
  error?: string;
};
function matchesRemote(sync: WebDavSync | undefined, settings: WebDavSettings, etag: string | null) {
  return (
    !!sync?.revision &&
    !!etag &&
    sync.url === settings.url &&
    sync.path === settings.path &&
    sync.etag === etag
  );
}
// 查询 WebDAV 配置状态；未配置环境变量时只返回 configured:false，不发起网络请求。
export async function webdavStatus(path: string): Promise<WebDavStatus> {
  const settings = webdavSettings();
  if (!settings) return { configured: false };
  const base: WebDavStatus = { configured: true, url: settings.url, path: settings.path, synced: false };
  try {
    const remote = await webdavInfo(settings);
    const sync = await readWebDavSync(path);
    const synced =
      remote.exists &&
      matchesRemote(sync, settings, remote.etag) &&
      sync?.revision === revision(await source(path));
    return { ...base, ...remote, synced };
  } catch (error) {
    // 远端暂时不可达或凭据错误时仍返回配置信息，让控制台展示错误并允许重试。
    return { ...base, error: safeError(error) };
  }
}
async function finishSync(path: string, settings: WebDavSettings, etag: string | null, local: string) {
  try {
    await writeWebDavSync(path, { etag, url: settings.url, path: settings.path, revision: local });
  } catch {
    return {
      configured: true,
      url: settings.url,
      path: settings.path,
      synced: false,
      error: localize(
        '配置已传输，但无法保存同步记录。请先核对两端配置。',
        'Transfer completed, but the sync record could not be saved. Check both copies.',
      ),
    };
  }
  return webdavStatus(path);
}
// 上传当前本地配置到 WebDAV；沿用本地修订号保护，并记录远端 ETag 以发现其他设备的修改。
export async function webdavPush(path: string, expected: string, force = false) {
  const settings = webdavSettings();
  requireThat(settings, '未配置 WebDAV。请设置 MEDIA_API_WEBDAV_URL 等环境变量后重启控制台。');
  const text = await source(path);
  requireThat(text, '没有可上传的本地配置。');
  try {
    parseConfig(JSON.parse(text.replace(/^\uFEFF/, '')));
  } catch {
    fail('本地配置不是有效的媒体配置。');
  }
  if (expected !== revision(text)) throw new Conflict();
  const sync = await readWebDavSync(path);
  const remote = await webdavInfo(settings);
  if (remote.exists && !force && !matchesRemote(sync, settings, remote.etag)) {
    if (
      !sync?.revision ||
      !sync.etag ||
      !remote.etag ||
      sync.url !== settings.url ||
      sync.path !== settings.path
    )
      fail('无法核实 WebDAV 上已有的配置版本，请先拉取核对或确认强制上传。', undefined, 'webdav_conflict');
    fail('WebDAV 上的配置已被其他设备修改，请先拉取核对。', undefined, 'webdav_conflict');
  }
  if (text !== (await source(path))) throw new Conflict();
  const result = await webdavPut(
    settings,
    text,
    remote.exists ? { ifMatch: remote.etag ?? '*' } : { createOnly: true },
  );
  return finishSync(path, settings, result.etag, expected);
}
// 从 WebDAV 拉取配置并替换本地文件：校验远端配置、保留 .bak 备份，并记录同步状态。
export async function webdavPull(path: string, expected: string) {
  const settings = webdavSettings();
  requireThat(settings, '未配置 WebDAV。请设置 MEDIA_API_WEBDAV_URL 等环境变量后重启控制台。');
  const remote = await webdavGet(settings);
  let cfg: Config;
  try {
    cfg = parseConfig(JSON.parse(remote.text.replace(/^\uFEFF/, '')));
  } catch {
    fail('WebDAV 上的配置不是有效的媒体配置。');
  }
  await replaceConfig(path, remote.text, cfg, expected);
  return finishSync(path, settings, remote.etag, revision(remote.text));
}
export async function update(req: IncomingMessage, path: string) {
  const parsed = (req.method === 'DELETE' ? removeInput : writeInput).safeParse(
    await consoleInput(req, CONFIG_LIMIT + 10 * 1024),
  );
  requireThat(parsed.success, '配置请求格式无效。');
  const input = parsed.data;
  const cfg = 'config' in input ? parseConfig(input.config) : null;
  const key = 'credential' in input ? input.credential : undefined;
  const next = 'config' in input ? `${JSON.stringify(input.config, null, 2)}\n` : '';
  requireThat(Buffer.byteLength(next) <= CONFIG_LIMIT, '配置超过 4 MiB。');
  await withConfigLock(path, async (prev) => {
    if (input.revision !== revision(prev)) throw new Conflict();
    if (prev && 'profile' in input) {
      await validateExistingBackup(path);
      const current = await loadConfig(path);
      requireThat(
        Object.keys(current.profiles).length === 1 && current.default === input.profile,
        '仅允许移除当前最后一个接口。',
      );
      if ((await source(path)) !== prev) throw new Conflict();
      await rename(path, `${path}.bak`);
      return;
    }
    requireThat(cfg, '未找到要移除的接口。');
    const staged = await stageConfig(path, prev, next);
    try {
      if (key) {
        const profile = cfg.profiles[key.profile];
        requireThat(Object.hasOwn(cfg.profiles, key.profile) && profile, '找不到密钥对应的接口。');
        await publishWithSecret(key.profile, profile, key.secret, () => publishConfig(path, prev, staged));
      } else await publishConfig(path, prev, staged);
      pruneHistory(path, cfg);
    } finally {
      await discard(staged.tmp);
      await discard(staged.backup);
    }
  });
}
export { type GalleryOptions, gallery } from './media/gallery.js';
