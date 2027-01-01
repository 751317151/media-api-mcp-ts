import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { dirname } from 'node:path';
import { z } from 'zod';
import { CONFIG_LIMIT, type Config, loadConfig, parseConfig, readConfigText } from './core/config.js';
import { publishWithSecret } from './core/credentials.js';
import { fail, Problem, requireThat, safeError, VERSION } from './core/errors.js';
import { ACTIVITY_PAGE_SIZE } from './core/limits.js';
import { localize, translate } from './core/locale.js';
import {
  readWebDavSync,
  type WebDavSettings,
  webdavGet,
  webdavInfo,
  webdavPut,
  writeWebDavSync,
} from './core/webdav.js';
import { planWebdav, sameTarget, type WebDavStatus } from './core/webdav-plan.js';
import {
  encryptedFile,
  localKeys,
  locked,
  publishKeys,
  seal,
  secretError,
  syncRevision,
  unseal,
  validateKeys,
} from './core/webdav-secrets.js';
import {
  acceptWebdavVault,
  checkWebdavConnection,
  makeVault,
  resolveWebdav,
} from './core/webdav-settings.js';
import { discard } from './core/workspace.js';
import { readTasks, type TaskFilter, taskPage } from './tasks/directory.js';
import { usageReport } from './tasks/limits.js';
import { historyWithAssets } from './tasks/provenance.js';
import { cancelBindings } from './tasks/routes.js';
import { discover } from './tasks/session.js';
import { alive, readStore, TaskStore, taskPath } from './tasks/store.js';
import { activeRequests } from './tasks/submissions.js';

export const revision = (text: string) => createHash('sha256').update(text).digest('hex');
export class Conflict extends Error {}
export class BackupConflict extends Conflict {}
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
function configFromText(text: string) {
  return parseConfig(JSON.parse(text.replace(/^\uFEFF/, '')));
}
// 只展示可恢复的备份，修订号和实际保留天数来自同一份内容。
async function backupInfo(path: string) {
  try {
    const info = await lstat(`${path}.bak`);
    if (!info.isFile()) return null;
    const text = await readConfigText(`${path}.bak`);
    return {
      path: `${path}.bak`,
      revision: revision(text),
      history_days: configFromText(text).history_days,
      bytes: Buffer.byteLength(text),
      modified: info.mtimeMs,
    };
  } catch {
    return null;
  }
}
export type ActivityQuery = { status?: TaskFilter; offset?: number; history_offset?: number };
type ActivitySettings = Pick<Config, 'history_days' | 'budget'> & { bindings: ReadonlySet<string> };
// 只缓存最近一个修订号的活动设置。每次重读磁盘，外部修改也会立即失效。
let cachedSettings: { revision: string; settings: ActivitySettings } | undefined;
function readConsoleConfig(text: string, rev: string) {
  let original: unknown;
  try {
    original = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    fail('打开控制台前请检查本地配置 JSON。');
  }
  const cfg = parseConfig(original);
  const settings = { history_days: cfg.history_days, budget: cfg.budget, bindings: cancelBindings(cfg) };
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
        const tasks = cfg
          ? readTasks(store, root, { limit: Number.MAX_SAFE_INTEGER }, cfg.bindings).items
          : [];
        return { ...current, tasks, receipts: tasks.map((task) => task.task_id).reverse() };
      }
      const offset = query.history_offset ?? 0;
      const history =
        cfg?.history_days && store
          ? store.history(root, ACTIVITY_PAGE_SIZE, cfg.history_days, offset)
          : { items: [], total: 0, priced: 0, estimated_usd: 0 };
      return {
        ...current,
        ...taskPage(
          store,
          root,
          query.status ?? 'all',
          query.offset ?? 0,
          ACTIVITY_PAGE_SIZE,
          cfg?.bindings,
        ),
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
    history_may_exist: !config && existsSync(taskPath(path)),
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
  confirm_history: z.boolean().optional(),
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
const restoreInput = z.strictObject({
  revision: z.string(),
  backup_revision: z.string().length(64),
  confirm_history: z.boolean().optional(),
});
// 在配置写锁内读取当前配置并执行写入流程；锁文件写入 PID，结束时清理临时锁。
async function withFileLock<T>(lockPath: string, run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const lock = await acquireConfigLock(lockPath);
  try {
    await lock.writeFile(String(process.pid));
    return await run();
  } finally {
    await lock.close();
    await discard(lockPath);
  }
}
export async function withConfigLock<T>(path: string, run: (prev: string) => Promise<T>): Promise<T> {
  return withFileLock(`${path}.lock`, async () => run(await source(path)));
}
async function validateExistingBackup(path: string) {
  const prior = await optionalSource(`${path}.bak`);
  if (prior === undefined) return;
  try {
    configFromText(prior);
    return prior;
  } catch {
    fail('已有的 .bak 文件不是媒体配置，请先移走再保存。');
  }
}
// 暂存成功前由本函数负责清理，避免备份写入失败后遗留文件。
async function stageConfig(path: string, prev: string, next: string, restoring = false) {
  requireThat(Buffer.byteLength(next) <= CONFIG_LIMIT, '配置超过 4 MiB。');
  const expectedBackup = restoring ? next : await validateExistingBackup(path);
  const tmp = `${path}.${randomUUID()}.part`;
  const backup = `${tmp}.bak`;
  try {
    await writeFile(tmp, next, { mode: 0o600, flag: 'wx' });
    if (prev) await writeFile(backup, prev, { mode: 0o600, flag: 'wx' });
    return { tmp, backup, expectedBackup, restoring };
  } catch (error) {
    await discard(tmp);
    await discard(backup);
    throw error;
  }
}
async function checkBackup(path: string, expected: string | undefined) {
  if ((await optionalSource(`${path}.bak`)) !== expected) throw new BackupConflict();
}
type Staged = Awaited<ReturnType<typeof stageConfig>>;
// 换存备份后发布失败时，只撤回自己的写入，不覆盖第三方随后修改的备份。
async function rollbackBackup(path: string, prev: string, staged: Staged) {
  if (staged.expectedBackup === undefined) {
    if ((await optionalSource(`${path}.bak`)) === prev) await discard(`${path}.bak`);
    return;
  }
  if (!staged.restoring) await writeFile(staged.backup, staged.expectedBackup, { mode: 0o600, flag: 'wx' });
  if ((await optionalSource(`${path}.bak`)) === prev)
    await rename(staged.restoring ? staged.tmp : staged.backup, `${path}.bak`);
}
// 原子发布临时文件并把上一份配置换存为 .bak；没有旧配置时用硬链接避免覆盖并发写入。
async function publishConfig(path: string, prev: string, staged: Staged) {
  await checkBackup(path, staged.expectedBackup);
  if (prev) {
    if ((await source(path)) !== prev) throw new Conflict();
    await rename(staged.backup, `${path}.bak`);
    try {
      await checkBackup(path, prev);
      if ((await source(path)) !== prev) throw new Conflict();
      await rename(staged.tmp, path);
    } catch (error) {
      await rollbackBackup(path, prev, staged);
      throw error;
    }
  } else {
    await link(staged.tmp, path).catch((e) => {
      if (e.code === 'EEXIST') throw new Conflict();
      throw e;
    });
    if (staged.restoring && (await optionalSource(`${path}.bak`)) === staged.expectedBackup)
      await discard(`${path}.bak`);
  }
}
// 配置发布后立即落实保留期，避免在两次定时清理之间回退配置时又看到过期记录。
function pruneHistory(path: string, cfg: Config) {
  if (!existsSync(taskPath(path))) return;
  try {
    const store = new TaskStore(path);
    try {
      store.pruneHistory(cfg.history_days);
    } finally {
      store.close();
    }
  } catch {
    // 配置和凭据已发布，刷新时应立即重试清理，即使上一轮定时清理刚刚结束。
    sweptAt.delete(path);
    fail(
      '配置已保存，但历史清理未完成。请检查本地数据库并刷新控制台。',
      undefined,
      'history_cleanup_failed',
    );
  }
}
// 移除最后一个接口后仍可能保留历史，不能把没有配置文件当成没有历史。
function reducesHistory(path: string, prev: string, days: number) {
  return days === 0 || (prev ? days < configFromText(prev).history_days : existsSync(taskPath(path)));
}
// 调用方持有写锁，核对版本和确认信息后才暂存配置。
async function replaceConfig(
  path: string,
  prev: string,
  next: string,
  cfg: Config,
  restoring = false,
  withKeys: (publish: () => Promise<void>) => Promise<void> = (publish) => publish(),
) {
  // 仅轮换密钥时不应把有用的上一份配置备份覆盖为当前配置。
  if (!restoring && prev === next && (await validateExistingBackup(path)) !== undefined) {
    await withKeys(async () => {
      if ((await source(path)) !== prev) throw new Conflict();
    });
    pruneHistory(path, cfg);
    return;
  }
  const staged = await stageConfig(path, prev, next, restoring);
  try {
    await withKeys(() => publishConfig(path, prev, staged));
    pruneHistory(path, cfg);
  } finally {
    await discard(staged.tmp);
    await discard(staged.backup);
  }
}
// 从上一份备份恢复配置：写前校验备份、沿用配置锁与修订号保护，并把当前配置换回 .bak 以便再次回退。
export async function restore(req: IncomingMessage, path: string) {
  const parsed = restoreInput.safeParse(await consoleInput(req, 4096));
  requireThat(parsed.success, '恢复请求格式无效。');
  const input = parsed.data;
  await withConfigLock(path, async (prev) => {
    if (input.revision !== revision(prev)) throw new Conflict();
    let backup: string;
    let cfg: Config;
    try {
      backup = await readConfigText(`${path}.bak`);
      cfg = configFromText(backup);
    } catch {
      fail('备份文件不存在或不是有效的媒体配置。');
    }
    if (input.backup_revision !== revision(backup)) throw new BackupConflict();
    requireThat(
      input.confirm_history || !reducesHistory(path, prev, cfg.history_days),
      '请先确认提交历史保留策略的变化。',
    );
    await replaceConfig(path, prev, backup, cfg, true);
  });
}
// 查询已生效的连接。未设置时不访问远端。
export async function webdavStatus(
  path: string,
  expected?: string,
  signal?: AbortSignal,
  mode: 'status' | 'pullIfSafe' | 'review' = 'status',
): Promise<WebDavStatus> {
  const settings = await resolveWebdav(path, expected);
  return statusFor(path, settings && { ...settings, signal }, mode);
}
// 强 ETag 不可用时，绑定预检已读取的文件内容。时间仅用于展示。
function remoteRevision(exists: boolean, etag: string | null, text?: string) {
  return revision(JSON.stringify(exists ? [etag, etag ? null : text] : []));
}
function checkRemote(expected: string | undefined, exists: boolean, etag: string | null, text?: string) {
  if (expected && expected !== remoteRevision(exists, etag, text))
    fail('远端备份已变化，请重新核对备份时间后再试。', undefined, 'webdav_review_expired');
}
async function snapshot(settings: WebDavSettings, text: string) {
  const local = revision(text);
  if (!settings.vault || !text) return { stamp: local, keys: [] };
  const keys = await localKeys(configFromText(text));
  return { stamp: syncRevision(settings.vault, local, keys), keys };
}
function remoteConfig(text: string) {
  try {
    return configFromText(text);
  } catch {
    fail('WebDAV 上的配置不是有效的媒体配置。');
  }
}
function requireVault(settings: WebDavSettings) {
  if (settings.vaultUnavailable) secretError('无法读取同步密码，请重新输入并保存。');
}
// 锁定标识同时绑定文件内容及服务端版本。没有强 ETag 时也能识别输入密码期间的变化。
function unlockId(download: Awaited<ReturnType<typeof webdavGet>>) {
  return revision(JSON.stringify([download.etag, revision(download.text)]));
}
async function needsUnlock(settings: WebDavSettings, raw: string) {
  if (!encryptedFile(raw)) return false;
  if (!settings.vault) return true;
  try {
    const { text, keys } = await unseal(settings.vault, raw);
    validateKeys(remoteConfig(text), keys);
    return false;
  } catch (error) {
    if (error instanceof Problem && error.code === 'webdav_secret') return true;
    throw error;
  }
}
function lockedStatus(
  settings: WebDavSettings,
  file: Awaited<ReturnType<typeof webdavGet>>,
  local_revision: string,
): WebDavStatus {
  return {
    configured: true,
    url: settings.url,
    path: settings.path,
    exists: true,
    etag: file.etag,
    ...(file.modified && { modified: file.modified }),
    bytes: Buffer.byteLength(file.text),
    synced: false,
    local_revision,
    plan: 'locked',
    unlock: {
      id: unlockId(file),
      connection_revision: settings.revision ?? '',
      can_remember: !settings.environment,
    },
  };
}
async function statusFor(
  path: string,
  settings?: WebDavSettings,
  mode: 'status' | 'pullIfSafe' | 'review' = 'status',
): Promise<WebDavStatus> {
  if (!settings) return { configured: false };
  const record = await readWebDavSync(path);
  const sync = sameTarget(record, settings) ? record : undefined;
  const base: WebDavStatus = {
    configured: true,
    url: settings.url,
    path: settings.path,
    synced: false,
    synced_at: sync?.synced_at,
    last_action: sync?.last_action,
  };
  try {
    const remote = await webdavInfo(settings);
    const text = await optionalSource(path);
    const local_revision = revision(text ?? '');
    const { stamp } = await snapshot(settings, text ?? '');
    const plan = planWebdav(
      remote,
      sync,
      text === undefined ? undefined : stamp,
      text === undefined && existsSync(`${path}.bak`),
    );
    // 马上拉取时由传输本身检查并解密，避免对同一版本重复下载和派生密钥。
    const transferring = mode === 'pullIfSafe' && plan === 'pull' && !settings.vaultUnavailable;
    const review = mode === 'review';
    let reviewedFile: Awaited<ReturnType<typeof webdavGet>> | undefined;
    if (
      remote.exists &&
      !transferring &&
      (settings.vaultUnavailable ||
        !sync?.revision ||
        !remote.etag ||
        remote.etag !== sync.etag ||
        (review && !remote.modified))
    ) {
      const downloaded = await webdavGet(settings, remote.etag);
      reviewedFile = downloaded;
      // 部分服务只在 GET 中提供修改时间。无强 ETag 时优先使用与下载内容一起返回的时间。
      if (downloaded.modified) remote.modified = downloaded.modified;
      if (await needsUnlock(settings, downloaded.text))
        return { ...base, ...remote, ...lockedStatus(settings, downloaded, local_revision) };
    }
    requireVault(settings);
    return {
      ...base,
      ...remote,
      synced: plan === 'current',
      plan,
      ...(review
        ? {
            remote_revision: remoteRevision(
              remote.exists,
              reviewedFile?.etag ?? remote.etag,
              reviewedFile?.text,
            ),
          }
        : {}),
      local_revision,
      ...(settings.vault ? { sync_revision: stamp } : {}),
    };
  } catch (error) {
    if (error instanceof Problem && (error.code === 'webdav_secret' || error.code === 'webdav_conflict'))
      throw error;
    return { ...base, error: safeError(error) };
  }
}
// 自动执行时绑定决策所依据的远端版本。手动同步仍可由用户确认覆盖。
type AutoTransfer = { etag: string | null; signal: AbortSignal; sync_revision?: string };
async function finishSync(
  path: string,
  settings: WebDavSettings,
  etag: string | null,
  local: string,
  action: 'push' | 'pull',
  stamp = local,
): Promise<WebDavStatus> {
  try {
    await writeWebDavSync(path, {
      synced_at: Date.now(),
      last_action: action,
      connection: settings.connection,
      etag,
      url: settings.url,
      path: settings.path,
      revision: stamp,
    });
  } catch {
    return {
      configured: true,
      url: settings.url,
      path: settings.path,
      synced: false,
      transferred: action,
      local_revision: local,
      error: localize(
        '配置已传输，但无法保存同步记录。请先核对两端配置。',
        'Transfer completed, but the sync record could not be saved. Check both copies.',
      ),
    };
  }
  // 传输已完成。即使后续远端核对失败，也要让控制台发现刚写入的本地配置。
  return { local_revision: local, transferred: action, ...(await statusFor(path, settings)) };
}
// 上传当前本地配置到 WebDAV；沿用本地修订号保护，并记录远端 ETag 以发现其他设备的修改。
export async function webdavPush(
  path: string,
  expected: string,
  force = false,
  connection?: string,
  auto?: AutoTransfer,
  reviewed?: string,
) {
  // 不在网络请求期间持有配置写锁，同一份配置的多进程传输单独互斥。
  return withFileLock(`${path}.webdav.lock`, async () => {
    const settings = await resolveWebdav(path, connection);
    requireThat(settings, '未配置 WebDAV。请在系统设置中保存连接，或设置 MEDIA_API_WEBDAV_URL。');
    settings.signal = auto?.signal;
    const text = await source(path);
    requireThat(text, '没有可上传的本地配置。');
    try {
      configFromText(text);
    } catch {
      fail('本地配置不是有效的媒体配置。');
    }
    if (expected !== revision(text)) throw new Conflict();
    const record = await readWebDavSync(path);
    const sync = sameTarget(record, settings) ? record : undefined;
    const remote = await webdavInfo(settings);
    if (!remote.exists || remote.etag) checkRemote(reviewed, remote.exists, remote.etag);
    // 强制上传只跳过共同基线检查。先验证即将被覆盖的文件，PUT 必须指向同一强版本。
    if (remote.exists) {
      const downloaded = await webdavGet(settings, remote.etag);
      if (!remote.etag) checkRemote(reviewed, true, downloaded.etag, downloaded.text);
      if (await needsUnlock(settings, downloaded.text)) locked();
      if (!encryptedFile(downloaded.text)) remoteConfig(downloaded.text);
      if (!remote.etag)
        fail('远端缺少强 ETag，无法安全覆盖。请使用新的远端文件路径。', undefined, 'webdav_unverified');
    }
    requireVault(settings);
    const { keys, stamp } = await snapshot(settings, text);
    if (auto) {
      const plan = planWebdav(remote, sync, stamp);
      if (
        remote.etag !== auto.etag ||
        (settings.vault && auto.sync_revision !== stamp) ||
        (plan !== 'push' && plan !== 'first_upload')
      )
        throw new Conflict();
    }
    if (remote.exists && !force && !(sync?.revision && remote.etag && sync.etag === remote.etag)) {
      if (!sync?.revision || !sync.etag || !remote.etag)
        fail(
          '无法核实 WebDAV 上已有的配置版本，请先拉取核对或确认强制上传。',
          undefined,
          'webdav_conflict',
        );
      fail('WebDAV 上的配置已被其他设备修改，请先拉取核对。', undefined, 'webdav_conflict');
    }
    const body = settings.vault ? await seal(settings.vault, text, keys) : text;
    if (
      text !== (await source(path)) ||
      (settings.vault && stamp !== (await snapshot(settings, text)).stamp)
    )
      throw new Conflict();
    await checkWebdavConnection(path, connection ?? settings.revision);
    auto?.signal.throwIfAborted();
    const result = await webdavPut(
      settings,
      body,
      remote.etag ? { ifMatch: remote.etag } : { createOnly: true },
    );
    return finishSync(path, settings, result.etag, expected, 'push', stamp);
  });
}
export class HistoryConfirmation extends Problem {
  constructor(
    readonly days: number,
    readonly confirmation: string,
    readonly modified?: string,
  ) {
    super(translate('请先确认提交历史保留策略的变化。'));
  }
}
async function overwritesKeys(cfg: Config, keys: Awaited<ReturnType<typeof unseal>>['keys']) {
  if (!keys.length) return false;
  const incoming = new Map(keys);
  return (await localKeys(cfg)).some(([name, value]) => incoming.has(name) && incoming.get(name) !== value);
}
function needsHistoryConfirmation(path: string, prev: string, cfg: Config) {
  return (
    cfg.history_days === 0 || (existsSync(taskPath(path)) && reducesHistory(path, prev, cfg.history_days))
  );
}
async function installRemote(
  path: string,
  prev: string,
  cfg: Config,
  remote: Awaited<ReturnType<typeof unseal>>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await replaceConfig(path, prev, remote.text, cfg, false, (publish) =>
    publishKeys(cfg, remote.keys, async () => {
      signal?.throwIfAborted();
      await publish();
    }),
  );
}
// 从 WebDAV 拉取配置并替换本地文件，保留 .bak 备份，并记录同步状态。
export async function webdavPull(
  path: string,
  expected: string,
  confirmed?: string,
  connection?: string,
  auto?: AutoTransfer,
  reviewed?: string,
) {
  return withFileLock(`${path}.webdav.lock`, async () => {
    const settings = await resolveWebdav(path, connection);
    requireThat(settings, '未配置 WebDAV。请在系统设置中保存连接，或设置 MEDIA_API_WEBDAV_URL。');
    settings.signal = auto?.signal;
    const downloaded = await webdavGet(settings, auto?.etag);
    checkRemote(reviewed, true, downloaded.etag, downloaded.text);
    requireVault(settings);
    let payload: Awaited<ReturnType<typeof unseal>>;
    try {
      payload = await unseal(settings.vault, downloaded.text);
    } catch (error) {
      if (auto && error instanceof Problem && encryptedFile(downloaded.text))
        return lockedStatus(settings, downloaded, expected);
      throw error;
    }
    const remote = { ...payload, etag: downloaded.etag };
    const cfg = remoteConfig(remote.text);
    const target = revision(remote.text);
    const stamp = settings.vault ? syncRevision(settings.vault, target, remote.keys) : target;
    await withConfigLock(path, async (prev) => {
      await checkWebdavConnection(path, connection ?? settings.revision);
      const current = revision(prev);
      // 不依赖远端是否提供 ETag。确认仅适用于这次核对的本地和远端内容。
      const confirmation = revision(
        JSON.stringify([path, current, stamp, settings.url, settings.path, settings.connection]),
      );
      if (confirmed !== undefined && (confirmed !== confirmation || expected !== current))
        fail('配置已变化，请刷新后重新拉取并核对历史保留策略。', undefined, 'history_confirmation_expired');
      if (expected !== current) throw new Conflict();
      if (auto) {
        auto.signal.throwIfAborted();
        const record = await readWebDavSync(path);
        const baseline = sameTarget(record, settings) ? record : undefined;
        const local = await snapshot(settings, prev);
        if (settings.vault && auto.sync_revision !== local.stamp) throw new Conflict();
        const plan = planWebdav(
          { exists: true, etag: remote.etag, modified: null, bytes: null },
          baseline,
          prev ? local.stamp : undefined,
          !prev && existsSync(`${path}.bak`),
        );
        if (plan !== 'pull') throw new Conflict();
        if (!baseline?.revision && (await overwritesKeys(cfg, remote.keys)))
          fail('本机已有不同的 API 密钥，请核对后手动拉取。', undefined, 'webdav_credentials');
      }
      if (auto && changesKeyTarget(prev ? configFromText(prev) : undefined, cfg))
        fail('请手动拉取并核对环境变量密钥对应的接口地址。', undefined, 'webdav_credentials');
      if (!confirmed && needsHistoryConfirmation(path, prev, cfg))
        throw new HistoryConfirmation(cfg.history_days, confirmation, downloaded.modified);
      await installRemote(path, prev, cfg, remote, auto?.signal);
    });
    return finishSync(path, settings, remote.etag, target, 'pull', stamp);
  });
}
const unlockInput = z.strictObject({
  revision: z.string().length(64),
  connection_revision: z.string().length(64),
  id: z.string().length(64),
  passphrase: z.string().min(1).max(256),
  remember: z.boolean(),
});
// 使用旧连接核对本机是否有修改。切换加密设置后，旧记录不能再用于授权上传。
export async function webdavUnlock(path: string, body: unknown) {
  const parsed = unlockInput.safeParse(body);
  requireThat(parsed.success, 'WebDAV 请求格式无效。');
  const input = parsed.data;
  return withFileLock(`${path}.webdav.lock`, async () => {
    const settings = await resolveWebdav(path, input.connection_revision);
    if (!settings) throw new Conflict();
    const vault = makeVault(input.passphrase, settings.password);
    const file = await webdavGet(settings);
    if (unlockId(file) !== input.id || !encryptedFile(file.text))
      fail('远端文件已变化，请刷新 WebDAV 状态后重新解锁。', undefined, 'webdav_conflict');
    const remote = await unseal(vault, file.text);
    const cfg = remoteConfig(remote.text);
    validateKeys(cfg, remote.keys);
    const target = revision(remote.text);
    const result = await withConfigLock(path, async (prev) => {
      await checkWebdavConnection(path, input.connection_revision);
      if (revision(prev) !== input.revision) throw new Conflict();
      const record = await readWebDavSync(path);
      const baseline = !settings.vaultUnavailable && sameTarget(record, settings) ? record : undefined;
      const local = await snapshot(settings, prev);
      const info = {
        exists: true,
        etag: file.etag,
        modified: file.modified ?? null,
        bytes: Buffer.byteLength(file.text),
      };
      const plan = planWebdav(
        info,
        baseline,
        prev ? local.stamp : undefined,
        !prev && existsSync(`${path}.bak`),
      );
      let review: WebDavStatus['review'];
      if (plan === 'pull') {
        // 普通同步的旧基线没有记录本机 API 密钥，不自动替换已有的不同密钥。
        if (
          changesKeyTarget(prev ? configFromText(prev) : undefined, cfg) ||
          ((!settings.vault || !baseline?.revision) && (await overwritesKeys(cfg, remote.keys)))
        )
          review = 'credentials';
        else if (needsHistoryConfirmation(path, prev, cfg)) review = 'history';
      }
      const form = await acceptWebdavVault(path, input.connection_revision, vault, input.remember);
      const next = await resolveWebdav(path, form.revision);
      if (!next?.vault) secretError('无法读取同步密码，请重新输入并保存。');
      if (plan !== 'pull' || review) {
        const webdav: WebDavStatus = {
          ...info,
          configured: true,
          synced: false,
          url: next.url,
          path: next.path,
          local_revision: input.revision,
          plan: plan === 'current' || plan === 'push' ? 'choose' : plan,
          review,
        };
        return { form, webdav };
      }
      await installRemote(path, prev, cfg, remote);
      return { form, next, stamp: syncRevision(next.vault, target, remote.keys) };
    });
    const webdav =
      result.webdav ?? (await finishSync(path, result.next, file.etag, target, 'pull', result.stamp));
    return { form: result.form, webdav };
  });
}
// “立即同步”仅执行能够安全确定方向的操作。没有共同基线时交由用户选择。
export async function syncNow(path: string, expected: string, connection?: string) {
  const info = await webdavStatus(path, connection, undefined, 'pullIfSafe');
  requireThat(info.configured, '未配置 WebDAV。请在系统设置中保存连接，或设置 MEDIA_API_WEBDAV_URL。');
  if (info.error) return info;
  if (info.local_revision !== expected) throw new Conflict();
  const auto = {
    signal: new AbortController().signal,
    etag: info.etag ?? null,
    sync_revision: info.sync_revision,
  };
  if (info.plan === 'push' || info.plan === 'first_upload')
    return webdavPush(path, expected, false, connection, auto);
  if (info.plan === 'pull') return webdavPull(path, expected, undefined, connection, auto);
  return info;
}
function changesKeyTarget(previous: Config | undefined, next: Config) {
  const profiles = Object.values(previous?.profiles ?? {});
  return Object.values(next.profiles).some(({ auth, base_url }) => {
    if (auth.type === 'none' || !auth.key_env) return false;
    const prior = profiles.filter((p) => p.auth.type !== 'none' && p.auth.key_env === auth.key_env);
    return (
      (prior.length > 0 || Object.hasOwn(process.env, auth.key_env)) &&
      !prior.some((p) => p.base_url === base_url)
    );
  });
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
      const prior = await validateExistingBackup(path);
      const current = await loadConfig(path);
      requireThat(
        Object.keys(current.profiles).length === 1 && current.default === input.profile,
        '仅允许移除当前最后一个接口。',
      );
      if ((await source(path)) !== prev) throw new Conflict();
      await checkBackup(path, prior);
      await rename(path, `${path}.bak`);
      return;
    }
    requireThat(cfg && 'config' in input, '未找到要移除的接口。');
    if (!input.confirm_history && existsSync(taskPath(path))) {
      requireThat(
        prev && cfg.history_days >= configFromText(prev).history_days,
        '请先确认提交历史保留策略的变化。',
      );
    }
    await replaceConfig(path, prev, next, cfg, false, async (publish) => {
      if (!key) return publish();
      const profile = cfg.profiles[key.profile];
      requireThat(Object.hasOwn(cfg.profiles, key.profile) && profile, '找不到密钥对应的接口。');
      await publishWithSecret(key.profile, profile, key.secret, publish);
    });
  });
}
export { type GalleryOptions, gallery } from './media/gallery.js';
