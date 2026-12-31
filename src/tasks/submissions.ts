import { randomUUID } from 'node:crypto';
import type { Config } from '../core/config.js';
import { requireThat } from '../core/errors.js';
import type { Saved, Trace } from '../core/trace.js';
import { locateAsset } from '../media/catalog.js';
import { readTasks } from './directory.js';
import { cancelBindings } from './routes.js';
import { alive, hash, readStore, requestKey, requestLifetime, type TaskStore } from './store.js';

type Stage = 'preparing' | 'waiting' | 'downloading' | 'saving';
type Phase =
  Stage | 'completed' | 'recoverable' | 'uncertain' | 'not_submitted' | 'cancelled' | 'failed' | 'unknown';

// One incarnation per successful reservation. Never attach a late recovery to a reused request_id.
export function startRun(
  store: TaskStore,
  root: string,
  guard: string,
  count: number,
  timeout: number,
  days: number,
) {
  const id = randomUUID().replaceAll('-', '');
  const now = Date.now();
  store.db
    .prepare(
      "INSERT INTO request_runs(id,guard,scope,created,deadline,pid,phase,requested,keep_files) VALUES(?,?,?,?,?,?,'preparing',?,?)",
    )
    .run(id, guard, hash(root), now, now + timeout * 1000, process.pid, count, Number(days > 0));
  return id;
}

export function updateStage(store: TaskStore, run: string, stage: Stage) {
  const result = store.db
    .prepare('UPDATE request_runs SET phase=? WHERE id=? AND pid=?')
    .run(stage, run, process.pid);
  requireThat(result.changes === 1, 'Could not update request status.');
}

export function recordOutput(
  store: TaskStore,
  run: string,
  position: number,
  file: Saved,
  modified: number,
  days: number,
  version: string,
) {
  store.transaction(() => {
    const row = store.db
      .prepare('UPDATE request_runs SET saved=saved+1 WHERE id=? RETURNING keep_files,created')
      .get(run);
    requireThat(row, 'Request record unavailable.');
    if (days && row.keep_files && Number(row.created) > Date.now() - days * 86400000) {
      store.db
        .prepare('INSERT INTO request_files(run,position,asset,modified,bytes) VALUES(?,?,?,?,?)')
        .run(run, position, file.asset_id, modified, file.bytes);
      store.db.prepare('INSERT INTO file_versions VALUES(?,?,?)').run(run, position, version);
    }
  });
}

export function finishRun(store: TaskStore, run: string, trace: Trace, original: boolean) {
  const phase =
    trace.status === 'cancelled'
      ? 'cancelled'
      : trace.providerFailed
        ? 'failed'
        : original && !trace.submitted
          ? 'not_submitted'
          : 'uncertain';
  if (original) {
    store.db
      .prepare('UPDATE request_runs SET pid=NULL,phase=?,finished=? WHERE id=? AND pid=?')
      .run(phase, Date.now(), run, process.pid);
  } else {
    // A crashed owner leaves its PID behind even after a receipt is reclaimed.
    const owner = store.db.prepare('SELECT pid,deadline FROM request_runs WHERE id=?').get(run);
    if (!owner || running(owner.pid, owner.deadline, Date.now())) return;
    store.db
      .prepare('UPDATE request_runs SET pid=NULL,phase=?,finished=? WHERE id=? AND pid IS ?')
      .run(phase, Date.now(), run, owner.pid ?? null);
  }
}

function running(pid: unknown, deadline: unknown, now: number) {
  return !!pid && Number(deadline) > now && alive(Number(pid));
}

export function activeRequests(store: TaskStore | undefined, root: string) {
  if (!store?.hasTable('request_runs')) return [];
  const now = Date.now();
  return store.db
    .prepare(
      'SELECT id,created,pid,deadline,phase FROM request_runs WHERE scope=? AND pid IS NOT NULL AND deadline>? ORDER BY created DESC',
    )
    .all(hash(root), now)
    .filter((r) => running(r.pid, r.deadline, now))
    .map((r) => ({
      id: r.id,
      phase: r.phase,
      created: r.created,
      elapsed_ms: Math.max(0, now - Number(r.created)),
    }));
}

function snapshot(store: TaskStore, root: string, key: string, cfg: Config) {
  const days = cfg.history_days;
  const now = Date.now();
  // Read the owner, receipts and published references in the same SQLite snapshot.
  store.db.exec('BEGIN');
  try {
    const row = store.db
      .prepare('SELECT * FROM request_runs WHERE guard=? AND scope=? AND created>?')
      .get(key, hash(root), now - requestLifetime);
    if (!row) return;
    const id = String(row.id);
    const receipts = readTasks(
      store,
      root,
      { limit: Number.MAX_SAFE_INTEGER },
      cancelBindings(cfg),
      id,
    ).items;
    const files =
      days && Number(row.created) > now - days * 86400000 && store.hasTable('file_versions')
        ? store.db
            .prepare(
              'SELECT asset,modified,bytes,version FROM request_files JOIN file_versions USING(run,position) WHERE run=? ORDER BY position',
            )
            .all(id)
        : [];
    const active = running(row.pid, row.deadline, now);
    let phase: Phase;
    if (active) phase = row.phase as Stage;
    else if (receipts.some((r) => r.status === 'in_use'))
      phase = receipts.some((r) => r.status === 'in_use' && (r.kind === 'download' || r.content_pending))
        ? 'downloading'
        : 'waiting';
    else if (receipts.length) phase = 'recoverable';
    else if (Number(row.saved) >= Number(row.requested)) phase = 'completed';
    else if (row.phase === 'cancelled' || row.phase === 'failed') phase = row.phase;
    else if (row.phase === 'not_submitted' || row.phase === 'preparing') phase = 'not_submitted';
    else phase = 'uncertain';
    const created = Number(row.created);
    const end =
      active || receipts.some((r) => r.status === 'in_use')
        ? now
        : Number(row.finished ?? Math.min(now, Number(row.deadline)));
    return {
      id,
      phase,
      created,
      elapsed_ms: Math.max(0, end - created),
      saved: Number(row.saved),
      requested: Number(row.requested),
      receipts,
      files,
    };
  } finally {
    store.db.exec('ROLLBACK');
  }
}

export async function submissionStatus(config: string, root: string, cfg: Config, requestId: string) {
  const result = readStore(config, (store) =>
    store?.hasTable('request_runs') ? snapshot(store, root, requestKey(root, requestId), cfg) : undefined,
  );
  if (!result) return { phase: 'unknown', next_action: 'check_provider_history', assets: [], receipts: [] };
  const { files, ...status } = result;
  const assets = [];
  for (const row of files) {
    try {
      const file = await locateAsset(root, cfg, String(row.asset));
      if (row.version === file.version && file.modified === row.modified && file.bytes === row.bytes)
        assets.push({ asset_id: file.asset_id, relative_path: file.relative_path, bytes: file.bytes });
    } catch {
      /* Moved, deleted or outside the current output configuration. */
    }
  }
  const next_action = (() => {
    switch (status.phase) {
      case 'recoverable':
        return 'check_receipts';
      case 'failed':
      case 'uncertain':
        return 'check_provider_history';
      case 'not_submitted':
        return 'check_inputs';
      case 'completed':
        return assets.length < status.saved ? 'check_files' : 'none';
      case 'cancelled':
        return 'check_provider_history';
      default:
        return 'wait';
    }
  })();
  return { ...status, assets, next_action };
}
