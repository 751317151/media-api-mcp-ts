import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Action, Operation } from '../core/config.js';
import { fail, requireThat } from '../core/errors.js';
import { forgetProtected, protect, unprotect } from './protection.js';

export interface Receipt {
  kind: 'poll' | 'download';
  output: string;
  value: string;
  action: Action;
  profile: string;
  model: string;
  endpoint: string;
  n: number;
  covered: string[];
  mapping: Operation['result'];
  history?: string;
  max?: number;
  cancelEndpoint?: string;
  contentEndpoint?: string;
  pollUrl?: string;
  pollSeconds?: number;
}
export interface Claim {
  code: string;
  owner: string;
  entry: Receipt;
  blob: Uint8Array;
}
interface RecordInput {
  profile: string;
  action: Action;
  count: number;
  cost?: number;
  status: string;
}
const id = () => randomUUID().replaceAll('-', '');
export const hash = (path: string) =>
  createHash('sha256')
    .update(process.platform === 'win32' ? path.toLowerCase() : path)
    .digest('hex');
export const taskPath = (config: string) =>
  resolve(dirname(config), `media-${hash(resolve(config)).slice(0, 12)}.sqlite`);
const unavailable = 'No matching receipt. Check project, expiry and provider history.';
const releaseProtected = (data: Uint8Array) => {
  void forgetProtected(data).catch(() => undefined);
};
export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function readStore<T>(config: string, fn: (store?: TaskStore) => T) {
  const store = existsSync(taskPath(config)) ? new TaskStore(config, true) : undefined;
  try {
    return fn(store);
  } finally {
    store?.close();
  }
}

/** Each operation uses a short SQL statement. Claims stay owned across awaits and processes. */
export class TaskStore {
  readonly db: DatabaseSync;
  private readonly configScope: string;
  private readonly held = new Map<string, string>();
  private closed = false;
  constructor(config: string, readOnly = false) {
    this.configScope = hash(resolve(config));
    const path = taskPath(config);
    const dir = dirname(path);
    if (!readOnly) mkdirSync(dir, { recursive: true, mode: 0o700 });
    requireThat(
      !lstatSync(dir).isSymbolicLink() && (!existsSync(path) || lstatSync(path).isFile()),
      'Task database must be a local file.',
    );
    this.db = new DatabaseSync(path, { readOnly, allowExtension: false, timeout: 2500 });
    if (!readOnly)
      this.db.exec(
        'PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; ' +
          'CREATE TABLE IF NOT EXISTS receipts (code TEXT PRIMARY KEY,scope TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,protected BLOB NOT NULL,owner TEXT,pid INTEGER);' +
          'CREATE INDEX IF NOT EXISTS by_scope ON receipts(scope,expires);' +
          'CREATE TABLE IF NOT EXISTS history (id TEXT PRIMARY KEY,scope TEXT NOT NULL,created INTEGER NOT NULL,profile TEXT,action TEXT,status TEXT,requested INTEGER,saved INTEGER DEFAULT 0,estimated_usd REAL);' +
          'CREATE INDEX IF NOT EXISTS recent_history ON history(scope,created);' +
          'CREATE TABLE IF NOT EXISTS submissions (key TEXT PRIMARY KEY,digest TEXT NOT NULL,created INTEGER NOT NULL,status TEXT NOT NULL);' +
          'CREATE INDEX IF NOT EXISTS submission_age ON submissions(created);' +
          'CREATE TABLE IF NOT EXISTS asset_tags(scope TEXT,asset TEXT,tags TEXT NOT NULL,PRIMARY KEY(scope,asset));' +
          'CREATE TABLE IF NOT EXISTS task_info(code TEXT PRIMARY KEY REFERENCES receipts(code) ON DELETE CASCADE,kind TEXT,next_poll INTEGER,progress REAL);' +
          'CREATE TABLE IF NOT EXISTS task_retry(code TEXT PRIMARY KEY REFERENCES receipts(code) ON DELETE CASCADE,until_ms INTEGER NOT NULL);' +
          'CREATE TABLE IF NOT EXISTS usage_limits(id TEXT PRIMARY KEY,created INTEGER NOT NULL,micros INTEGER,profile TEXT,pid INTEGER);' +
          'CREATE INDEX IF NOT EXISTS usage_date ON usage_limits(created);' +
          'CREATE TABLE IF NOT EXISTS flow_receipts(code TEXT PRIMARY KEY REFERENCES receipts(code) ON DELETE CASCADE,step TEXT NOT NULL);' +
          'CREATE INDEX IF NOT EXISTS by_step ON flow_receipts(step);' +
          'CREATE TABLE IF NOT EXISTS flows(id TEXT PRIMARY KEY,plan TEXT NOT NULL,checkpoint TEXT NOT NULL,pid INTEGER,owner TEXT);',
      );
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  hasTable(name: string) {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  }
  progress(code: string, interval: number, percent?: number) {
    this.db
      .prepare('UPDATE task_info SET next_poll=?,progress=coalesce(?,progress) WHERE code=?')
      .run(Date.now() + interval * 1000, percent ?? null, code);
  }
  // Provider-requested waits survive restarts and differ from ordinary polling suggestions.
  defer(code: string, until: number) {
    this.db
      .prepare(
        'INSERT INTO task_retry VALUES(?,?) ON CONFLICT(code) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)',
      )
      .run(code, until);
  }
  retryAt(code: string, respectPollInterval = false) {
    const required = this.hasTable('task_retry')
      ? this.db.prepare('SELECT until_ms FROM task_retry WHERE code=?').get(code)?.until_ms
      : null;
    const scheduled =
      respectPollInterval && this.hasTable('task_info')
        ? this.db.prepare('SELECT next_poll FROM task_info WHERE code=?').get(code)?.next_poll
        : null;
    return Math.max(Number(required ?? 0), Number(scheduled ?? 0));
  }
  close() {
    if (this.closed) return;
    for (const [code, owner] of this.held) this.release({ code, owner });
    this.db.close();
    this.closed = true;
  }
  sweep(days: number) {
    const now = Date.now();
    this.db.prepare('DELETE FROM submissions WHERE created<=?').run(now - 7 * 86400000);
    for (const row of this.db
      .prepare('SELECT code,owner,pid FROM receipts WHERE owner IS NOT NULL')
      .all()) {
      if (!alive(Number(row.pid)))
        this.db
          .prepare('UPDATE receipts SET owner=NULL,pid=NULL WHERE code=? AND owner=?')
          .run(String(row.code), String(row.owner));
    }
    for (const row of this.db
      .prepare('SELECT DISTINCT pid FROM usage_limits WHERE pid IS NOT NULL')
      .all()) {
      if (!alive(Number(row.pid)))
        this.db.prepare('UPDATE usage_limits SET pid=NULL WHERE pid=?').run(Number(row.pid));
    }
    this.db.prepare('DELETE FROM usage_limits WHERE created<? AND pid IS NULL').run(now - 32 * 86400000);
    const gone = this.db
      .prepare('DELETE FROM receipts WHERE expires<=? AND owner IS NULL RETURNING protected')
      .all(now);
    for (const row of gone) releaseProtected(row.protected as Uint8Array);
    this.db.prepare('DELETE FROM history WHERE created<=?').run(now - days * 86400000);
  }
  // Claim before the POST. Even a process crash must leave a duplicate guard behind.
  reserve(root: string, requestId: string, digest: string) {
    const key = createHash('sha256')
      .update(JSON.stringify([hash(root), requestId]))
      .digest('hex');
    const result = this.db
      .prepare(
        "INSERT INTO submissions(key,digest,created,status) VALUES(?,?,?,'unconfirmed') ON CONFLICT(key) DO NOTHING",
      )
      .run(key, digest, Date.now());
    if (result.changes === 1)
      return {
        key,
        providerKey: createHash('sha256')
          .update(JSON.stringify(['media-api-mcp-ts', this.configScope, key]))
          .digest('hex'),
      };
    const row = this.db.prepare('SELECT digest,status FROM submissions WHERE key=?').get(key);
    requireThat(row, 'Could not verify the existing submission. Check provider history.');
    return { conflict: row.digest !== digest, status: String(row.status) };
  }
  finishSubmission(key: string, status: string) {
    this.db.prepare('UPDATE submissions SET status=? WHERE key=?').run(status, key);
  }
  pending(root: string) {
    return this.db
      .prepare('SELECT code FROM receipts WHERE scope=? AND created<=? AND expires>? ORDER BY created')
      .all(hash(root), Date.now() + 60000, Date.now())
      .map((r) => String(r.code));
  }
  async begin(root: string, entry: Receipt, ttl: number, step?: string) {
    requireThat(entry.value.length > 0 && entry.value.length <= 16384, 'Invalid recovery reference.');
    const code = id();
    const owner = id();
    const created = Date.now();
    const blob = await protect(code, JSON.stringify(entry));
    try {
      this.transaction(() => {
        this.db
          .prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?)')
          .run(code, hash(root), created, created + ttl * 1000, blob, owner, process.pid);
        this.db
          .prepare('INSERT INTO task_info(code,kind,next_poll) VALUES(?,?,?)')
          .run(code, entry.kind, entry.pollSeconds ? created + entry.pollSeconds * 1000 : null);
        if (step) this.db.prepare('INSERT INTO flow_receipts VALUES(?,?)').run(code, step);
      });
      this.held.set(code, owner);
      return { code, owner, entry, blob };
    } catch (e) {
      releaseProtected(blob);
      throw e;
    }
  }
  async claim(root: string, code: string, step?: string, cancel = false): Promise<Claim> {
    requireThat(/^[0-9a-f]{32}$/.test(code), unavailable);
    const scope = hash(root);
    const owner = id();
    const now = Date.now();
    const row = this.db
      .prepare('SELECT owner,pid FROM receipts WHERE code=? AND scope=? AND created<=? AND expires>?')
      .get(code, scope, now + 60000, now);
    requireThat(row, unavailable);
    if (!cancel) {
      const binding = this.db.prepare('SELECT step FROM flow_receipts WHERE code=?').get(code);
      requireThat(
        binding?.step === step,
        'Use media_run_workflow with the original plan to resume this task.',
      );
    }
    if (row.owner && alive(Number(row.pid))) fail('Receipt is in use. Check media_status before retrying.');
    const acquired = this.db
      .prepare(
        'UPDATE receipts SET owner=?,pid=? WHERE code=? AND scope=? AND owner IS ? AND expires>? RETURNING protected',
      )
      .get(owner, process.pid, code, scope, row.owner ?? null, now);
    requireThat(acquired, 'Receipt is in use or unavailable.');
    this.held.set(code, owner);
    try {
      const blob = acquired.protected as Uint8Array;
      requireThat(blob.byteLength < 256 * 1024, unavailable);
      const entry = JSON.parse(await unprotect(code, blob)) as Receipt;
      return { code, owner, entry, blob };
    } catch {
      this.release({ code, owner });
      fail('Could not open receipt. Check OS credentials or MEDIA_API_TASK_KEY.');
    }
  }
  async update(claim: Claim) {
    const blob = await protect(claim.code, JSON.stringify(claim.entry));
    try {
      const result = this.db
        .prepare('UPDATE receipts SET protected=? WHERE code=? AND owner=?')
        .run(blob, claim.code, claim.owner);
      requireThat(result.changes === 1, unavailable);
      releaseProtected(claim.blob);
      claim.blob = blob;
    } catch (e) {
      releaseProtected(blob);
      throw e;
    }
  }
  retire(claim: Claim) {
    const { changes } = this.db
      .prepare('DELETE FROM receipts WHERE code=? AND owner=?')
      .run(claim.code, claim.owner);
    requireThat(changes === 1, unavailable);
    this.held.delete(claim.code);
    releaseProtected(claim.blob);
  }
  release({ code, owner }: Pick<Claim, 'code' | 'owner'>) {
    if (this.held.get(code) !== owner) return;
    this.db.prepare('UPDATE receipts SET owner=NULL,pid=NULL WHERE code=? AND owner=?').run(code, owner);
    this.held.delete(code);
  }
  record(root: string, info: RecordInput, days: number) {
    if (!days) return '';
    const key = id();
    this.db
      .prepare(
        'INSERT INTO history(id,scope,created,profile,action,status,requested,estimated_usd) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        key,
        hash(root),
        Date.now(),
        info.profile,
        info.action,
        info.status,
        info.count,
        info.cost ?? null,
      );
    return key;
  }
  finish(key: string, state: string, saved: number) {
    if (!key) return;
    // Independent URL receipts may finish in different processes. Aggregate in one SQL statement.
    this.db
      .prepare(
        `UPDATE history SET status=CASE
        WHEN saved+? >= requested THEN 'completed'
        WHEN saved+? > 0 THEN 'partial'
        ELSE ? END, saved=saved+? WHERE id=?`,
      )
      .run(saved, saved, state, saved, key);
  }
  history(root: string, limit: number, days = 30) {
    const scope = hash(root);
    const cutoff = Date.now() - days * 86400000;
    const items = this.db
      .prepare(
        'SELECT id,created,profile,action,status,requested,saved,estimated_usd FROM history WHERE scope=? AND created>? ORDER BY created DESC,rowid DESC LIMIT ?',
      )
      .all(scope, cutoff, limit);
    const totals = this.db
      .prepare(
        'SELECT COALESCE(SUM(estimated_usd),0) AS estimate,COUNT(*) AS total,COUNT(estimated_usd) AS priced FROM history WHERE scope=? AND created>?',
      )
      .get(scope, cutoff);
    return {
      items,
      total: Number(totals?.total),
      priced: Number(totals?.priced),
      estimated_usd: Number(totals?.estimate),
    };
  }
}
