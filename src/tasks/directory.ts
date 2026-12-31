import type { Config } from '../core/config.js';
import { webmAlias } from '../media/identity.js';
import type { Arguments } from '../tools.js';
import { alive, hash, readStore, TaskStore } from './store.js';

function taskParams(root: string, now = Date.now()) {
  return [hash(root), now, now + 60000] as const;
}

function placeholders(values: readonly unknown[]) {
  return values.map(() => '?').join(',');
}

// 后台仅取本轮可处理的 ID 和有效期。保留旧数据库中没有附表的回执。
export function dueTasks(config: string, root: string, now: number) {
  return readStore(config, (store) => {
    if (!store) return [];
    const info = store.hasTable('task_info');
    const retry = store.hasTable('task_retry');
    const flows = store.hasTable('flow_receipts');
    const sql = `SELECT r.code,r.pid,r.expires FROM receipts r
 WHERE r.scope=? AND r.expires>? AND r.created<=?
 ${info ? 'AND NOT EXISTS (SELECT 1 FROM task_info WHERE code=r.code AND next_poll>?)' : ''}
 ${flows ? 'AND NOT EXISTS (SELECT 1 FROM flow_receipts WHERE code=r.code)' : ''}
 ${retry ? 'AND NOT EXISTS (SELECT 1 FROM task_retry WHERE code=r.code AND until_ms>?)' : ''}
 ORDER BY r.expires,r.created,r.rowid DESC`;
    const rows = store.db
      .prepare(sql)
      .iterate(...taskParams(root, now), ...(info ? [now] : []), ...(retry ? [now] : []));
    const owners = new Map<number, boolean>();
    const due: { task_id: string; expires: number }[] = [];
    for (const row of rows) {
      const pid = Number(row.pid);
      if (pid) {
        if (!owners.has(pid)) owners.set(pid, alive(pid));
        if (owners.get(pid)) continue;
      }
      due.push({ task_id: String(row.code), expires: Number(row.expires) });
    }
    return due;
  });
}

export function taskSnapshot(config: string, root: string) {
  return readStore(config, (store) => readTasks(store, root, { limit: Number.MAX_SAFE_INTEGER }).items);
}

function activePids(store: TaskStore, args: ReturnType<typeof taskParams>) {
  return store.db
    .prepare(
      'SELECT DISTINCT pid FROM receipts WHERE scope=? AND expires>? AND created<=? AND pid IS NOT NULL',
    )
    .all(...args)
    .map((row) => Number(row.pid))
    .filter((pid) => pid && alive(pid));
}

export function listTasks(
  config: string,
  root: string,
  { status, offset = 0, limit = 20 }: Arguments,
  bindings?: ReadonlySet<string>,
) {
  return readStore(config, (store) => {
    if (!store) return { items: [], total: 0, next_offset: null };
    // 数量与分页在同一快照读取，避免后台任务完成时两者不一致。
    store.db.exec('BEGIN');
    try {
      let total: number;
      let items: ReturnType<typeof describeTask>[];
      if (status && status !== 'in_use') {
        const page = taskPage(store, root, status, offset, limit, bindings);
        total = page.task_page.total;
        items = page.tasks;
      } else {
        const args = taskParams(root);
        // MCP 只需要匹配数，不需要控制台的全量计数。进程状态在本次查询中只核对一次。
        const owners = status === 'in_use' ? activePids(store, args) : undefined;
        if (owners?.length === 0) return { items: [], total: 0, next_offset: null };
        const filter = owners ? ` AND r.pid IN (${placeholders(owners)})` : '';
        const params = owners ? [...args, ...owners] : args;
        total = Number(
          store.db
            .prepare(
              `SELECT count(*) AS total FROM receipts r WHERE scope=? AND expires>? AND created<=?${filter}`,
            )
            .get(...params)?.total,
        );
        const rows =
          offset >= total
            ? []
            : store.db
                .prepare(
                  `${taskQuery(store)}${filter} ORDER BY r.created DESC,r.rowid DESC LIMIT ? OFFSET ?`,
                )
                .all(...params, limit, offset);
        items = rows.map((row) => describeTask(row, status ?? taskState(row), bindings));
      }
      return { items, total, next_offset: offset + limit < total ? offset + limit : null };
    } finally {
      store.db.exec('COMMIT');
    }
  });
}
function taskState(row: Record<string, unknown>) {
  return row.pid && alive(Number(row.pid)) ? 'in_use' : row.kind === 'download' ? 'download' : 'pending';
}
type TaskStatus = NonNullable<Arguments['status']>;
export type TaskFilter = TaskStatus | 'workflow' | 'all';

function describeTask(row: Record<string, unknown>, status: string, bindings?: ReadonlySet<string>) {
  return {
    task_id: String(row.task_id),
    status,
    cancellable:
      status === 'pending' &&
      row.kind === 'poll' &&
      typeof row.binding === 'string' &&
      !!bindings?.has(row.binding),
    resume_with: row.workflow ? 'media_run_workflow' : 'media_get_task',
    kind: row.kind === 'content' ? 'poll' : row.kind ? String(row.kind) : null,
    ...(row.kind === 'content' ? { content_pending: true } : {}),
    created: Number(row.created),
    expires: Number(row.expires),
    progress: row.progress == null ? null : Number(row.progress),
    next_poll_at: Math.max(Number(row.next_poll ?? 0), Number(row.until_ms ?? 0)) || null,
  };
}

function taskQuery(store: TaskStore) {
  const info = store.hasTable('task_info');
  const flows = store.hasTable('flow_receipts');
  const retry = store.hasTable('task_retry');
  const cancel = store.hasTable('task_cancel');
  return `SELECT r.code AS task_id,r.created,r.expires,r.pid,r.rowid AS position,
 ${flows ? 'EXISTS(SELECT 1 FROM flow_receipts f WHERE f.code=r.code)' : '0'} AS workflow,
 ${info ? 't.kind,t.progress,t.next_poll' : 'NULL AS kind,NULL AS progress,NULL AS next_poll'},
 ${retry ? 'd.until_ms' : 'NULL AS until_ms'},
 ${cancel ? 'c.binding' : 'NULL AS binding'}
 FROM receipts r ${info ? 'LEFT JOIN task_info t ON t.code=r.code' : ''}
 ${retry ? 'LEFT JOIN task_retry d ON d.code=r.code' : ''}
 ${cancel ? 'LEFT JOIN task_cancel c ON c.code=r.code' : ''}
 WHERE r.scope=? AND r.expires>? AND r.created<=?`;
}

export function readTasks(
  store: TaskStore | undefined,
  root: string,
  { status, limit = 20, offset = 0 }: Arguments,
  bindings?: ReadonlySet<string>,
  run?: string,
) {
  const rows = store
    ? store.db
        .prepare(
          `${taskQuery(store)} ${run ? 'AND r.code IN (SELECT code FROM request_receipts WHERE run=?)' : ''} ORDER BY r.created DESC,r.rowid DESC`,
        )
        .iterate(...taskParams(root), ...(run ? [run] : []))
    : [];
  const items: ReturnType<typeof describeTask>[] = [];
  let total = 0;
  for (const row of rows) {
    const state = taskState(row);
    if (status && status !== state) continue;
    if (total >= offset && items.length < limit) items.push(describeTask(row, state, bindings));
    total++;
  }
  return { items, total, next_offset: offset + limit < total ? offset + limit : null };
}

// 控制台页和计数共用一个只读快照。先核对占用回执的进程，每个 PID 只检查一次。
export function taskPage(
  store: TaskStore | undefined,
  root: string,
  status: TaskFilter,
  offset: number,
  limit: number,
  bindings?: ReadonlySet<string>,
) {
  const empty = { tasks: [], task_page: { total: 0, all_total: 0, pollable: 0, status, offset } };
  if (!store) return empty;
  const args = taskParams(root);
  const active = activePids(store, args);
  const inUse = active.length ? `pid IN (${placeholders(active)})` : '0';
  const query = `WITH tasks AS (${taskQuery(store)}), states AS (
    SELECT *,CASE WHEN ${inUse} THEN 'in_use' WHEN kind='download' THEN 'download' ELSE 'pending' END AS state FROM tasks
  )`;
  const filter = status === 'all' ? '1' : status === 'workflow' ? 'workflow' : 'state=?';
  const params = [...args, ...active, ...(filter === 'state=?' ? [status] : [])];
  const counts = store.db
    .prepare(
      `${query} SELECT count(*) AS all_total, sum(state!='download') AS pollable, sum(${filter}) AS total FROM states`,
    )
    .get(...params);
  const total = Number(counts?.total ?? 0);
  const rows =
    offset >= total
      ? []
      : store.db
          .prepare(
            `${query} SELECT * FROM states WHERE ${filter} ORDER BY created DESC,position DESC LIMIT ? OFFSET ?`,
          )
          .all(...params, limit, offset);
  return {
    tasks: rows.map((row) => describeTask(row, String(row.state), bindings)),
    task_page: {
      total,
      all_total: Number(counts?.all_total ?? 0),
      pollable: Number(counts?.pollable ?? 0),
      status,
      offset,
    },
  };
}
export function readTags(config: string, root: string, asset?: string | readonly string[], cfg?: Config) {
  const ids = typeof asset === 'string' ? [asset] : asset;
  if (ids?.length === 0) return new Map<string, string[]>();
  return readStore(config, (store) => {
    const map = new Map<string, string[]>();
    if (!store?.hasTable('asset_tags')) return map;
    // MCP 一页最多 100 项。把旧 WebM ID 一并查出，整页只读一次标签表。
    const keys = ids?.flatMap((id) => {
      const alias = webmAlias(root, cfg, id);
      return alias ? [id, alias] : [id];
    });
    const filter = keys ? ` AND asset IN (${placeholders(keys)})` : '';
    const rows = store.db
      .prepare(`SELECT asset,tags FROM asset_tags WHERE scope=?${filter}`)
      .all(hash(root), ...(keys ?? []));
    for (const row of rows) map.set(String(row.asset), JSON.parse(String(row.tags)));
    // 读取时保留旧数据库，视频标签优先，补上旧音频 ID 中的其他标签。
    if (cfg)
      for (const [id, tags] of map) {
        if (!id.startsWith('asset:audio:')) continue;
        const video = webmAlias(root, cfg, id);
        if (!video) continue;
        map.set(video, [...new Set([...(map.get(video) ?? []), ...tags])]);
        map.delete(id);
      }
    return map;
  });
}
export function setTags(config: string, root: string, asset: string, tags: string[], cfg?: Config) {
  return { asset_id: asset, tags: setTagsBatch(config, root, [asset], tags, cfg) };
}
export function setTagsBatch(config: string, root: string, assets: string[], tags: string[], cfg?: Config) {
  const store = new TaskStore(config);
  const unique = [...new Set(tags)];
  try {
    const scope = hash(root);
    const values = unique.length ? [JSON.stringify(unique)] : [];
    const statement = store.db.prepare(
      unique.length
        ? 'INSERT INTO asset_tags VALUES(?,?,?) ON CONFLICT(scope,asset) DO UPDATE SET tags=excluded.tags'
        : 'DELETE FROM asset_tags WHERE scope=? AND asset=?',
    );
    store.transaction(() => {
      for (const asset of assets) {
        statement.run(scope, asset, ...values);
        const alias = webmAlias(root, cfg, asset);
        if (alias) store.db.prepare('DELETE FROM asset_tags WHERE scope=? AND asset=?').run(scope, alias);
      }
    });
    return unique;
  } finally {
    store.close();
  }
}
