import { randomUUID } from 'node:crypto';
import type { Config, Target } from '../core/config.js';
import { Problem, requireThat } from '../core/errors.js';
import { controlsFor } from '../providers/adapter.js';
import { alive, readStore, type TaskStore } from './store.js';

export class LimitError extends Problem {
  quote?: Record<string, unknown>;
  constructor(
    readonly code: 'budget_exceeded' | 'profile_busy' | 'price_unknown',
    message: string,
    field?: string,
  ) {
    super(message, field);
  }
}
const unit = 1000000;
export function spending(store?: TaskStore, now = Date.now()) {
  const utc = new Date(now);
  const month = Date.UTC(utc.getUTCFullYear(), utc.getUTCMonth(), 1);
  const day = Math.floor(now / 86400000) * 86400000;
  const row = store?.hasTable('usage_limits')
    ? store.db
        .prepare(
          'SELECT SUM(micros) AS monthly,SUM(CASE WHEN created>=? THEN micros ELSE 0 END) AS daily FROM usage_limits WHERE created>=? AND micros IS NOT NULL',
        )
        .get(day, month)
    : undefined;
  return {
    daily_used_usd: Number(row?.daily ?? 0) / unit,
    monthly_used_usd: Number(row?.monthly ?? 0) / unit,
  };
}
export function toMicros(price: number) {
  const rounded = Math.round(price * unit);
  return rounded / unit < price ? rounded + 1 : rounded;
}
export function priceSource(t: Target) {
  return t.settings?.cost_usd !== undefined
    ? 'model'
    : t.op.cost_usd !== undefined
      ? 'operation'
      : 'unknown';
}
export function balances(b: Config['budget'], store?: TaskStore, now = Date.now()) {
  const usage = spending(store, now);
  const remaining = (cap: number | undefined, used: number) =>
    cap === undefined ? null : Math.max(0, Math.round(cap * unit) - Math.round(used * unit)) / unit;
  return {
    ...usage,
    daily_remaining_usd: remaining(b?.daily_usd, usage.daily_used_usd),
    monthly_remaining_usd: remaining(b?.monthly_usd, usage.monthly_used_usd),
  };
}
export function quoteRequest(config: string, cfg: Config, t: Target, count: number, duration: unknown) {
  const estimate = { estimated_usd: t.op.cost_usd ?? null, price_source: priceSource(t) };
  if (!cfg.budget) return estimate;
  return readStore(config, (store) => {
    const now = Date.now();
    const usage = balances(cfg.budget, store, now);
    const quote = { ...estimate, budget: { ...cfg.budget, ...usage } };
    try {
      checkLimits(cfg, t, count, duration, store, now, 0, usage);
      return quote;
    } catch (e) {
      if (e instanceof LimitError) e.quote = quote;
      throw e;
    }
  });
}
export function checkLimits(
  cfg: Config,
  t: Target,
  count: number,
  duration: unknown,
  store?: TaskStore,
  now = Date.now(),
  otherStepMicros = 0,
  snapshot?: ReturnType<typeof spending>,
) {
  const b = cfg.budget;
  if (!b) return;
  if (b.max_count !== undefined && count > b.max_count)
    throw new LimitError('budget_exceeded', 'Requested count exceeds max_count.', 'n');
  if (
    b.max_duration_seconds !== undefined &&
    typeof duration === 'number' &&
    (!controlsFor(t.op, t.action).includes('duration') || duration > b.max_duration_seconds)
  )
    throw new LimitError(
      'budget_exceeded',
      'Duration is not controllable or exceeds max_duration_seconds.',
      'duration',
    );
  if (b.per_request_usd === undefined && b.daily_usd === undefined && b.monthly_usd === undefined) return;
  const price = t.op.cost_usd;
  if (price === undefined)
    throw new LimitError(
      'price_unknown',
      'Set a price before using a monetary budget. No submission made.',
    );
  const usage = snapshot ?? spending(store, now);
  const micros = toMicros(price);
  for (const [key, used] of [
    ['per_request_usd', 0],
    ['daily_usd', usage.daily_used_usd],
    ['monthly_usd', usage.monthly_used_usd],
  ] as const) {
    const cap = b[key];
    if (
      cap !== undefined &&
      micros + Math.round(used * unit) + (key === 'per_request_usd' ? 0 : otherStepMicros) >
        Math.round(cap * unit)
    )
      throw new LimitError('budget_exceeded', `Configured ${key} would be exceeded. No submission made.`);
  }
  return { micros, ...usage };
}

// The caller also registers request_id in this transaction. Never hold a write lock across network I/O.
export function reserveLimits(
  store: TaskStore,
  cfg: Config,
  t: Target,
  count: number,
  duration: unknown,
  laterStepMicros = 0,
) {
  const now = Date.now();
  // Check the remaining workflow against shared caps, but reserve only this submission.
  const price = checkLimits(cfg, t, count, duration, store, now, laterStepMicros);
  const cap = t.profile.max_concurrency;
  if (!cap && price === undefined) return;
  const db = store.db;
  if (cap) {
    let active = 0;
    for (const row of db
      .prepare('SELECT id,pid FROM usage_limits WHERE profile=? AND pid IS NOT NULL')
      .all(t.name)) {
      if (alive(Number(row.pid))) active++;
      else db.prepare('UPDATE usage_limits SET pid=NULL WHERE id=?').run(String(row.id));
    }
    if (active >= cap)
      throw new LimitError(
        'profile_busy',
        'Profile concurrency limit reached. Check active work before retrying.',
      );
  }
  const id = randomUUID();
  db.prepare('INSERT INTO usage_limits VALUES(?,?,?,?,?)').run(
    id,
    now,
    price?.micros ?? null,
    cap ? t.name : null,
    cap ? process.pid : null,
  );
  return (submitted: boolean) => {
    const sql =
      submitted && price
        ? 'UPDATE usage_limits SET pid=NULL WHERE id=?'
        : 'DELETE FROM usage_limits WHERE id=?';
    requireThat(db.prepare(sql).run(id).changes === 1, 'Could not reconcile budget reservation.');
  };
}
