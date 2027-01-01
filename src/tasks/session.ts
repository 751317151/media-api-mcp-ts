import { existsSync } from 'node:fs';
import { namesIn } from '../core/capabilities.js';
import {
  actions,
  type Config,
  loadConfig,
  maxInputImages,
  medium,
  modelsFor,
  modelTarget,
  operation,
  outputFor,
  type Target,
} from '../core/config.js';
import { authHeaders } from '../core/credentials.js';
import { fail, IMAGE_LIMIT, MiB, requireThat, safeError, VERSION } from '../core/errors.js';
import { DEFAULT_HISTORY_DAYS } from '../core/limits.js';
import type { Saved, Trace } from '../core/trace.js';
import { type Context, outputFolder, workspace } from '../core/workspace.js';
import { controlsFor, type FileInput } from '../providers/adapter.js';
import type { Arguments } from '../tools.js';
import { budgetSummary, priceSource } from './limits.js';
import { saveImagePrompt } from './provenance.js';
import { receiptRoutes } from './routes.js';
import { type Claim, type Receipt, readStore, TaskStore, taskPath } from './store.js';
import { finishRun, recordOutput, startRun, submissionStatus, updateStage } from './submissions.js';

export function mediaLimit(t: Target) {
  const kind = medium(t.action);
  return kind === 'image'
    ? IMAGE_LIMIT
    : MiB * (kind === 'video' ? (t.profile.videos?.max_mb ?? 1024) : (t.profile.audio?.max_mb ?? 256));
}
export async function discover(cfg: Config, args: Arguments) {
  const models = [];
  for (const [profile, source] of Object.entries(cfg.profiles)) {
    if (args.profile && args.profile !== profile) continue;
    const configured = await authHeaders(profile, source).then(
      () => true,
      () => false,
    );
    for (const a of actions) {
      const base = operation(source, a);
      if (!base || (args.capability && args.capability !== a)) continue;
      const ids = modelsFor(source, base);
      for (const model of ids) {
        if (args.model && args.model !== model) continue;
        const { profile: p, op, settings } = modelTarget(profile, source, a, base, model);
        if (args.tag && !settings?.tags?.includes(args.tag)) continue;
        const kind = medium(a);
        const controls = controlsFor(op, a);
        const inputs = maxInputImages(op, a);
        const limits =
          kind === 'image'
            ? {
                size: controls.includes('size') ? p.images?.size : undefined,
                sizes: settings?.sizes,
                response_format:
                  !op.body || namesIn(op.body).has('response_format')
                    ? p.images?.response_format
                    : undefined,
                max_count: controls.includes('n') ? p.images?.max_count : 1,
              }
            : kind === 'video'
              ? {
                  size: controls.includes('size') ? p.videos?.size : undefined,
                  sizes: controls.includes('size') ? p.videos?.sizes : undefined,
                  duration: controls.includes('duration') ? p.videos?.duration : undefined,
                  durations: controls.includes('duration') ? p.videos?.durations : undefined,
                  fps: controls.includes('fps') ? p.videos?.fps : undefined,
                }
              : a === 'speech'
                ? {
                    voice: controls.includes('voice') ? p.audio?.voice : undefined,
                    voices: settings?.voices,
                    speed: controls.includes('speed') ? p.audio?.speed : undefined,
                  }
                : { duration: controls.includes('duration') ? p.audio?.duration : undefined };
        models.push({
          enabled: settings?.enabled ?? true,
          tags: settings?.tags ?? [],
          default_model: model === ids[0],
          transport: op.transport,
          remote_verified: null,
          profile,
          model,
          capability: a,
          configured,
          async: Boolean(op.poll),
          cancellable: Boolean(op.poll?.cancel),
          provider_idempotency: Boolean(op.idempotency_header),
          params: op.params,
          controls,
          ...(inputs ? { max_input_images: inputs } : {}),
          estimated_usd: op.cost_usd,
          prompt_max: op.prompt_max,
          duration_range: controls.includes('duration') ? op.duration_range : undefined,
          ...limits,
        });
      }
    }
  }
  return { models, default: cfg.default, defaults: cfg.defaults };
}
export function snapshots(
  config: string,
  root: string,
  history = false,
  limit = 20,
  days = DEFAULT_HISTORY_DAYS,
) {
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
    const image = operation(p, 'image');
    const target = image ? modelTarget(name, p, 'image', image, modelsFor(p, image)[0] ?? '') : undefined;
    const controls = image ? controlsFor(image, 'image') : [];
    profiles[name] = {
      configured,
      operations,
      default_image_enabled: target ? (target.settings?.enabled ?? true) : undefined,
      size: controls.includes('size') ? target?.profile.images?.size : undefined,
      max_count: controls.includes('n') ? target?.profile.images?.max_count : target ? 1 : undefined,
    };
    if (!configured && name === cfg.default) error = true;
  }
  const info: Record<string, unknown> = { version: VERSION, default: cfg.default, profiles };
  if (cfg.budget)
    info.budget = { ...cfg.budget, ...readStore(config, (store) => budgetSummary(cfg.budget, store)) };
  try {
    const root = await workspace(args.project_dir, ctx);
    const output = await outputFolder(root, cfg.output, false);
    const video = await outputFolder(root, cfg.outputs.video, false);
    const audio = await outputFolder(root, cfg.outputs.audio, false);
    Object.assign(info, { output, outputs: { image: output, video, audio } }, snapshots(config, root));
    if (args.request_id) info.submission = await submissionStatus(config, root, cfg, args.request_id);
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
    pollSeconds: kind === 'poll' ? poll?.interval : undefined,
    history,
    max: mediaLimit(t),
    ...receiptRoutes(t.profile, poll),
  };
}
export class Session {
  readonly trace: Trace;
  readonly root: string;
  readonly historyDays: number;
  readonly store?: TaskStore;
  history?: string;
  private submissionKey?: string;
  private run?: string;
  private position?: number;
  private readonly epoch?: number;
  private closed = false;
  constructor(
    private readonly config: string,
    root: string,
    trace: Trace,
    days: number,
    private readonly step?: string,
  ) {
    this.root = root;
    this.trace = trace;
    this.historyDays = days;
    try {
      this.store = new TaskStore(config);
      this.epoch = this.store.sweep(days);
    } catch {
      trace.warn('Local task storage unavailable. Interrupted work may not be recoverable.');
    }
  }
  reserve(requestId: string, digest: string, count: number, timeout: number) {
    requireThat(this.store, 'Local storage unavailable. Cannot protect request_id. No submission made.');
    const claim = this.store.reserve(this.root, requestId, digest);
    if (claim.key) {
      const days = this.epoch === this.store.historyEpoch() ? this.historyDays : 0;
      this.run = startRun(this.store, this.root, claim.key, count, timeout, days);
      this.submissionKey = claim.key;
      return claim.providerKey;
    }
    this.trace.duplicate = claim.conflict ? 'request_id_conflict' : 'duplicate_request';
    this.trace.originalStatus = claim.status;
    requireThat(
      !claim.conflict,
      'This request_id is already bound to different inputs. No new submission. Check provider history.',
    );
    fail(
      'Duplicate request_id. No new submission. Check media_status, media_history and existing files before proceeding.',
    );
  }
  stage(phase: 'waiting' | 'downloading' | 'saving') {
    if (!this.store || !this.run || !this.submissionKey) return;
    try {
      updateStage(this.store, this.run, phase);
    } catch (error) {
      if (phase === 'waiting') throw error;
      this.trace.warn('Could not update local request status. Check project assets.');
    }
  }
  private async retention() {
    if (!this.historyDays || this.epoch === undefined) return 0;
    try {
      const current = await loadConfig(this.config);
      if (!current.history_days && this.store?.historyEpoch() === this.epoch) this.store.pruneHistory(0);
      return Math.min(this.historyDays, current.history_days);
    } catch {
      this.trace.warn('Could not verify history settings. Skipping local history.');
      return 0;
    }
  }
  async published(file: Saved, index: number, modified: number, version: string) {
    if (!this.run || !this.store) return;
    try {
      const days = await this.retention();
      recordOutput(this.store, this.run, this.position ?? index, file, modified, days, version);
    } catch {
      this.trace.warn('File saved, but request tracking failed. Check project assets. Do not resubmit.');
    }
  }
  async log(t: Target, count: number, uploads: FileInput[], imagePrompt?: string) {
    try {
      const store = this.store;
      if (!store) return;
      const days = await this.retention();
      if (!days) return;
      this.history = store.transaction(() => {
        if (store.historyEpoch() !== this.epoch) return;
        const key = store.record(
          this.root,
          {
            profile: t.name,
            action: t.action,
            count,
            status: 'pending',
            cost: t.op.cost_usd,
            source: priceSource(t),
            model: t.model,
          },
          days,
          this.run,
        );
        // Optional request IDs protect submissions. All retained history can track outputs.
        if (!this.run)
          store.db
            .prepare(
              "INSERT INTO request_runs(id,scope,created,deadline,phase,requested,keep_files) SELECT id,scope,created,created,'waiting',requested,1 FROM history WHERE id=?",
            )
            .run(key);
        const insert = store.db.prepare(
          'INSERT INTO history_inputs(run,position,asset,version) VALUES(?,?,?,?)',
        );
        for (const [i, { reference }] of uploads.entries())
          insert.run(key, i + 1, reference?.asset_id ?? null, reference?.version ?? null);
        return key;
      });
      this.run ??= this.history;
      if (this.history && imagePrompt && medium(t.action) === 'image')
        await saveImagePrompt(store, this.root, this.history, imagePrompt).catch(() => {
          this.trace.warn(
            'Could not protect the image prompt locally. Prompt details will be unavailable.',
          );
        });
    } catch {
      this.trace.warn('Could not record local usage.');
    }
  }
  async track(entry: Receipt, ttl: number, position?: number, retryAt?: number) {
    if (!this.store) return;
    try {
      const c = await this.store.begin(this.root, entry, ttl, this.step, this.run, position, retryAt);
      this.trace.receipts.add(c.code);
      if (retryAt) this.trace.retryAt = Math.max(this.trace.retryAt ?? 0, retryAt);
      return c;
    } catch {
      this.trace.warn('Could not store a recovery receipt. If interrupted, check provider history.');
    }
  }
  async take(code: string, cancel = false, respectPollInterval = false) {
    requireThat(this.store, 'Local task storage unavailable.');
    const c = await this.store.claim(this.root, code, this.step, cancel);
    this.trace.receipts.add(code);
    this.trace.contentPending = !!c.entry.contentReady;
    if (cancel) {
      requireThat(!c.entry.contentReady, 'Job already completed. Recover the existing result instead.');
      requireThat(c.entry.kind !== 'download', 'A download receipt cannot cancel a provider job.');
    }
    // Recheck under exclusive ownership. An early lookup must not finish a run or rewrite history.
    const wait = cancel ? 0 : this.store.retryAt(code, respectPollInterval) - Date.now();
    if (wait > 0) {
      this.trace.taskId = code;
      this.trace.pollAfter = Math.ceil(wait / 1000);
      this.trace.status = 'pending';
      return;
    }
    return c;
  }
  // Attach only after local checks, so a rejected resume cannot rewrite elapsed time.
  beginRecovery(c: Claim) {
    requireThat(this.store, 'Local task storage unavailable.');
    this.history = c.entry.history;
    const link = this.store.db
      .prepare('SELECT run,position FROM request_receipts WHERE code=?')
      .get(c.code);
    if (link) {
      this.run = String(link.run);
      if (link.position != null) this.position = Number(link.position);
    }
  }
  defer(c: Claim | undefined, until: number) {
    if (!c) return;
    this.trace.retryAt = Math.max(this.trace.retryAt ?? 0, until);
    try {
      this.store?.defer(c.code, until);
    } catch {
      this.trace.warn('Could not save the provider wait. Check retry_after_seconds before recovery.');
    }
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
    if (!this.store || this.closed) return;
    this.closed = true;
    if (this.run) {
      try {
        finishRun(this.store, this.run, this.trace, !!this.submissionKey);
      } catch {
        this.trace.warn('Could not finish local request tracking. Check project assets.');
      }
    }
    if (this.submissionKey) {
      try {
        this.store.finishSubmission(
          this.submissionKey,
          this.trace.status === 'failed' && !this.trace.providerFailed ? 'unconfirmed' : this.trace.status,
        );
      } catch {
        this.trace.warn('Could not update the original submission status. Check provider history.');
      }
    }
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
