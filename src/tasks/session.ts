import { existsSync } from 'node:fs';
import {
  actions,
  type Config,
  maxInputImages,
  medium,
  modelsFor,
  operation,
  outputFor,
  type Target,
} from '../core/config.js';
import { authHeaders } from '../core/credentials.js';
import { IMAGE_LIMIT, MiB, requireThat, safeError, VERSION } from '../core/errors.js';
import type { Trace } from '../core/trace.js';
import { type Context, outputFolder, workspace } from '../core/workspace.js';
import { controlsFor, endpoint } from '../providers/adapter.js';
import type { Arguments } from '../tools.js';
import { type Claim, type Receipt, TaskStore, taskPath } from './store.js';

export function mediaLimit(t: Target) {
  const kind = medium(t.action);
  return kind === 'image'
    ? IMAGE_LIMIT
    : MiB * (kind === 'video' ? (t.profile.videos?.max_mb ?? 1024) : (t.profile.audio?.max_mb ?? 256));
}
export async function discover(cfg: Config, args: Arguments) {
  const models = [];
  for (const [profile, p] of Object.entries(cfg.profiles)) {
    if (args.profile && args.profile !== profile) continue;
    const configured = await authHeaders(profile, p).then(
      () => true,
      () => false,
    );
    for (const a of actions) {
      const op = operation(p, a);
      if (!op || (args.capability && args.capability !== a)) continue;
      const kind = medium(a);
      const controls = controlsFor(op, a);
      const inputs = maxInputImages(op, a);
      const limits =
        kind === 'image'
          ? {
              size: controls.includes('size') ? p.images?.size : undefined,
              max_count: controls.includes('n') ? p.images?.max_count : 1,
            }
          : kind === 'video'
            ? {
                size: p.videos?.size,
                sizes: p.videos?.sizes,
                duration: p.videos?.duration,
                durations: p.videos?.durations,
                fps: p.videos?.fps,
              }
            : a === 'speech'
              ? { voice: p.audio?.voice, speed: p.audio?.speed }
              : { duration: p.audio?.duration };
      for (const model of modelsFor(p, op))
        models.push({
          profile,
          model,
          capability: a,
          configured,
          async: Boolean(op.poll),
          cancellable: Boolean(op.poll?.cancel),
          params: op.params,
          controls,
          ...(inputs ? { max_input_images: inputs } : {}),
          estimated_usd: op.cost_usd,
          prompt_max: op.prompt_max,
          duration_range: op.duration_range,
          ...limits,
        });
    }
  }
  return { models, default: cfg.default, defaults: cfg.defaults };
}
export function snapshots(config: string, root: string, history = false, limit = 20, days = 30) {
  const empty = { items: [], total: 0, priced: 0, estimated_usd: 0 };
  if ((history && !days) || !existsSync(taskPath(config))) return history ? empty : { receipts: [] };
  const db = new TaskStore(config, true);
  try {
    return history ? db.history(root, limit, days) : { receipts: db.pending(root) };
  } finally {
    db.close();
  }
}
export async function status(cfg: Config, config: string, args: Arguments, ctx: Context) {
  const profiles: Record<string, unknown> = {};
  let error = false;
  for (const [name, p] of Object.entries(cfg.profiles)) {
    const configured = await authHeaders(name, p).then(
      () => true,
      () => false,
    );
    const operations = actions.filter((a) => operation(p, a)).map((a) => (a === 'image' ? 'generate' : a));
    profiles[name] = { configured, operations, size: p.images?.size, max_count: p.images?.max_count };
    if (!configured && name === cfg.default) error = true;
  }
  const info: Record<string, unknown> = { version: VERSION, default: cfg.default, profiles };
  try {
    const root = await workspace(args.project_dir, ctx);
    const output = await outputFolder(root, cfg.output, false);
    const video = await outputFolder(root, cfg.outputs.video, false);
    const audio = await outputFolder(root, cfg.outputs.audio, false);
    Object.assign(info, { output, outputs: { image: output, video, audio } }, snapshots(config, root));
  } catch (e) {
    info.workspace_error = safeError(e);
    error = true;
  }
  return { info, error };
}
export function recordFor(
  t: Target,
  out: string,
  n: number,
  kind: Receipt['kind'],
  value: string,
  history?: string,
): Receipt {
  const poll = t.op.poll;
  return {
    kind,
    output: out,
    value,
    action: t.action,
    profile: t.name,
    model: t.model,
    n,
    covered: [],
    mapping: t.op.result,
    history,
    max: mediaLimit(t),
    endpoint: poll ? endpoint(t.profile, poll.path, '{id}') : '',
    cancelEndpoint: poll?.cancel
      ? `${poll.cancel.method} ${endpoint(t.profile, poll.cancel.path, '{id}')}`
      : undefined,
    contentEndpoint: poll?.content_path ? endpoint(t.profile, poll.content_path, '{id}') : undefined,
  };
}
export class Session {
  readonly trace: Trace;
  readonly root: string;
  readonly historyDays: number;
  readonly store?: TaskStore;
  history?: string;
  constructor(config: string, root: string, trace: Trace, days: number) {
    this.root = root;
    this.trace = trace;
    this.historyDays = days;
    try {
      this.store = new TaskStore(config);
      this.store.sweep(days);
    } catch {
      trace.warn('Local task storage unavailable. Interrupted work may not be recoverable.');
    }
  }
  log(t: Target, count: number) {
    try {
      this.history = this.store?.record(
        this.root,
        { profile: t.name, action: t.action, count, status: 'pending', cost: t.op.cost_usd },
        this.historyDays,
      );
    } catch {
      this.trace.warn('Could not record local usage.');
    }
  }
  async track(entry: Receipt, ttl: number) {
    if (!this.store) return;
    try {
      const c = await this.store.begin(this.root, entry, ttl);
      this.trace.receipts.add(c.code);
      return c;
    } catch {
      this.trace.warn('Could not store a recovery receipt. If interrupted, check provider history.');
    }
  }
  async take(code: string) {
    requireThat(this.store, 'Local task storage unavailable.');
    const c = await this.store.claim(this.root, code);
    this.trace.receipts.add(code);
    this.history = c.entry.history;
    return c;
  }
  retire(c: Claim) {
    this.trace.receipts.delete(c.code);
    try {
      this.store?.retire(c);
    } catch {
      this.trace.warn(`Could not clear completed receipt ${c.code}. Do not use it again.`);
    }
  }
  async cover(c: Claim | undefined, position: string) {
    if (!c || c.entry.covered.includes(position)) return;
    c.entry.covered.push(position);
    if (c.entry.covered.length >= c.entry.n) {
      this.retire(c);
      return;
    }
    try {
      await this.store?.update(c);
    } catch {
      try {
        await this.store?.update(c);
      } catch {
        this.trace.warn('Could not save recovery progress. Check saved files before recovering.');
      }
    }
  }
  close() {
    if (!this.store) return;
    try {
      // A failed local check or transient poll error does not change an outstanding provider task.
      const transient =
        !this.trace.submitted && this.trace.status === 'failed' && this.trace.receipts.size > 0;
      if (this.history && !transient)
        this.store.finish(this.history, this.trace.status, this.trace.saved.length);
    } catch {
      this.trace.warn('Could not update local history.');
    }
    try {
      this.store.close();
    } catch {
      this.trace.warn('Could not close task storage.');
    }
  }
}
export function ttl(t: Target) {
  return t.profile.task_ttl ?? (medium(t.action) === 'image' ? 3600 : 86400);
}
export function expectedOutput(cfg: Config, c: Claim) {
  return outputFor(cfg, medium(c.entry.action));
}
