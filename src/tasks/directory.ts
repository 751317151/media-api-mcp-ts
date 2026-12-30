import type { Arguments } from '../tools.js';
import { alive, hash, readStore, TaskStore } from './store.js';

// Internal consumers need one consistent view even when another process retires a receipt.
export function taskSnapshot(config: string, root: string) {
  return listTasks(config, root, { limit: Number.MAX_SAFE_INTEGER }).items;
}
export function listTasks(config: string, root: string, args: Arguments) {
  return readStore(config, (store) => readTasks(store, root, args));
}
export function readTasks(
  store: TaskStore | undefined,
  root: string,
  { status, limit = 20, offset = 0 }: Arguments,
  run?: string,
) {
  const now = Date.now();
  const info = store?.hasTable('task_info');
  const flows = store?.hasTable('flow_receipts');
  const retry = store?.hasTable('task_retry');
  const rows =
    store?.db
      .prepare(`SELECT r.code AS task_id,r.created,r.expires,r.pid,
 ${flows ? 'EXISTS(SELECT 1 FROM flow_receipts f WHERE f.code=r.code)' : '0'} AS workflow,
 ${info ? 't.kind,t.progress,t.next_poll' : 'NULL AS kind,NULL AS progress,NULL AS next_poll'},
 ${retry ? 'd.until_ms' : 'NULL AS until_ms'}
 FROM receipts r ${info ? 'LEFT JOIN task_info t ON t.code=r.code' : ''}
 ${retry ? 'LEFT JOIN task_retry d ON d.code=r.code' : ''}
 WHERE r.scope=? AND r.expires>? AND r.created<=? ${run ? 'AND r.code IN (SELECT code FROM request_receipts WHERE run=?)' : ''} ORDER BY r.created DESC,r.rowid DESC`)
      .iterate(hash(root), now, now + 60000, ...(run ? [run] : [])) ?? [];
  const items: {
    task_id: string;
    resume_with: string;
    status: string;
    kind: string | null;
    content_pending?: boolean;
    created: number;
    expires: number;
    progress: number | null;
    next_poll_at: number | null;
  }[] = [];
  let total = 0;
  for (const { pid, ...row } of rows) {
    const state = pid && alive(Number(pid)) ? 'in_use' : row.kind === 'download' ? 'download' : 'pending';
    if (status && status !== state) continue;
    if (total >= offset && items.length < limit)
      items.push({
        task_id: String(row.task_id),
        status: state,
        resume_with: row.workflow ? 'media_run_workflow' : 'media_get_task',
        kind: row.kind === 'content' ? 'poll' : row.kind ? String(row.kind) : null,
        ...(row.kind === 'content' ? { content_pending: true } : {}),
        created: Number(row.created),
        expires: Number(row.expires),
        progress: row.progress == null ? null : Number(row.progress),
        next_poll_at: Math.max(Number(row.next_poll ?? 0), Number(row.until_ms ?? 0)) || null,
      });
    total++;
  }
  return { items, total, next_offset: offset + limit < total ? offset + limit : null };
}
export function readTags(config: string, root: string, asset?: string) {
  return readStore(config, (store) => {
    const map = new Map<string, string[]>();
    if (!store?.hasTable('asset_tags')) return map;
    const rows = store.db
      .prepare('SELECT asset,tags FROM asset_tags WHERE scope=? AND (? IS NULL OR asset=?)')
      .all(hash(root), asset ?? null, asset ?? null);
    for (const row of rows) map.set(String(row.asset), JSON.parse(String(row.tags)));
    return map;
  });
}
export function setTags(config: string, root: string, asset: string, tags: string[]) {
  const store = new TaskStore(config);
  const unique = [...new Set(tags)];
  try {
    if (unique.length)
      store.db
        .prepare(
          'INSERT INTO asset_tags VALUES(?,?,?) ON CONFLICT(scope,asset) DO UPDATE SET tags=excluded.tags',
        )
        .run(hash(root), asset, JSON.stringify(unique));
    else store.db.prepare('DELETE FROM asset_tags WHERE scope=? AND asset=?').run(hash(root), asset);
    return { asset_id: asset, tags: unique };
  } finally {
    store.close();
  }
}
