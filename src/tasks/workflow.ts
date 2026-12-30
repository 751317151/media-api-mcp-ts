import { createHash, randomUUID } from 'node:crypto';
import { type Action, type Config, loadConfig, medium, outputFor } from '../core/config.js';
import { authHeaders } from '../core/credentials.js';
import { requireThat, safeError } from '../core/errors.js';
import { Trace } from '../core/trace.js';
import type { Network } from '../core/transport.js';
import { outputFolder } from '../core/workspace.js';
import { imageReference } from '../media/catalog.js';
import { readInputs } from '../media/files.js';
import { type FileInput, variablesFor } from '../providers/adapter.js';
import { submissionEndpoint } from '../providers/endpoints.js';
import { type Arguments, generationTools, parseTool } from '../tools.js';
import { checkLimits, LimitError, spending, toMicros } from './limits.js';
import { generationTarget, Runner } from './runner.js';
import { Session } from './session.js';
import { alive, hash, readStore, TaskStore } from './store.js';

function digest(value: unknown) {
  const canonical = JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash('sha256').update(canonical).digest('hex');
}
interface Done {
  status: 'completed';
  asset_id: string;
  relative_path: string;
  checksum?: string;
}
interface Checkpoint {
  steps: Done[];
  task_id?: string;
  next_poll_at?: number;
  progress?: number;
  content_pending?: boolean;
  uncertain?: boolean;
  stopped?: boolean;
}
function checkpoint(store: TaskStore | undefined, id: string, plan: string): Checkpoint {
  const row = store?.hasTable('flows')
    ? store.db.prepare('SELECT plan,checkpoint,pid FROM flows WHERE id=?').get(id)
    : undefined;
  if (!row) return { steps: [] };
  requireThat(
    row.plan === plan,
    'Workflow ID is bound to different steps or configuration. Check prior results.',
  );
  requireThat(!row.pid || !alive(Number(row.pid)), 'Workflow is already running.');
  const state: Checkpoint = JSON.parse(String(row.checkpoint));
  // Recover an interrupted handoff between receipt creation and checkpoint save.
  if (store?.hasTable('flow_receipts') && (state.uncertain || state.task_id)) {
    const active = store.db
      .prepare(`SELECT r.code,t.kind,t.next_poll,t.progress FROM flow_receipts f JOIN receipts r ON r.code=f.code
      LEFT JOIN task_info t ON t.code=f.code WHERE f.step=? AND r.expires>?
      ORDER BY r.rowid DESC LIMIT 1`)
      .get(digest([id, state.steps.length]), Date.now());
    if (active) {
      if (state.task_id !== active.code) {
        state.next_poll_at = Number(active.next_poll ?? 0);
        delete state.progress;
      }
      state.content_pending = active.kind === 'content' || undefined;
      if (state.content_pending) delete state.progress;
      else if (active.progress != null) state.progress = Number(active.progress);
      state.next_poll_at = Math.max(
        state.next_poll_at ?? 0,
        Number(active.next_poll ?? 0),
        store.retryAt(String(active.code)),
      );
      state.task_id = String(active.code);
      state.uncertain = false;
    } else if (state.task_id) {
      delete state.task_id;
      state.stopped = true;
    }
  }
  return state;
}
function pendingInfo(state: Checkpoint) {
  if (!state.task_id) return {};
  return {
    task_id: state.task_id,
    ...(state.content_pending ? { content_pending: true } : {}),
    progress: state.progress,
    poll_after_seconds: Math.max(0, Math.ceil(((state.next_poll_at ?? 0) - Date.now()) / 1000)),
  };
}
function knownMicros(costs: (number | undefined)[]) {
  return costs.reduce<number>((sum, v) => sum + (v ?? 0), 0);
}
function remainingEstimate(state: Checkpoint, costs: (number | undefined)[]) {
  if (state.uncertain || state.stopped) return {};
  const unsubmitted = costs.slice(state.steps.length + (state.task_id ? 1 : 0));
  return {
    remaining_steps: unsubmitted.length,
    remaining_estimated_usd: unsubmitted.includes(undefined) ? null : knownMicros(unsubmitted) / 1e6,
  };
}
function paused(state: Checkpoint) {
  return { status: 'paused', next_step: state.steps.length + 1, next_action: 'review_remaining_steps' };
}
function claim(store: TaskStore, id: string, plan: string) {
  const owner = randomUUID();
  const state = store.transaction(() => {
    const current = checkpoint(store, id, plan);
    store.db
      .prepare(
        'INSERT INTO flows VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET pid=excluded.pid,owner=excluded.owner',
      )
      .run(id, plan, JSON.stringify(current), process.pid, owner);
    return current;
  });
  return {
    state,
    save() {
      requireThat(
        store.db
          .prepare('UPDATE flows SET checkpoint=? WHERE id=? AND owner=?')
          .run(JSON.stringify(state), id, owner).changes === 1,
        'Workflow checkpoint unavailable.',
      );
    },
    release() {
      store.db.prepare('UPDATE flows SET pid=NULL,owner=NULL WHERE id=? AND owner=?').run(id, owner);
    },
  };
}
function stepTarget(cfg: Config, step: NonNullable<Arguments['steps']>[number]) {
  const input = step.arguments;
  for (const key of ['image', 'images', 'project_dir', 'wait', 'preview', 'request_id'])
    requireThat(!Object.hasOwn(input, key), 'Use image_from and workflow-level options only.');
  const from = step.image_from;
  const ref = from
    ? step.tool === 'media_edit_image'
      ? { images: ['previous'] }
      : { image: 'previous' }
    : {};
  const [tool, args] = parseTool(step.tool, { ...input, ...ref, wait: false });
  args.preview = false;
  const base = generationTools[tool];
  requireThat(base && (args.n ?? 1) === 1, 'Use one generation output per step.');
  const action: Action =
    from && base === 'image' ? 'image_to_image' : from && base === 'video' ? 'image_video' : base;
  const target = generationTarget(cfg, action, args);
  submissionEndpoint(target, args);
  return { target, args, from };
}

export async function workflow(
  root: string,
  config: string,
  cfg: Config,
  args: Arguments,
  signal: AbortSignal,
  network?: Network,
) {
  requireThat(args.steps && args.workflow_id, 'Missing workflow steps.');
  const id = digest([hash(root), args.workflow_id]);
  const steps = args.steps.map((step) => stepTarget(cfg, step));
  const plan_id = digest([
    id,
    hash(config),
    cfg,
    args.steps,
    steps.map(({ target: t }) => [t.name, t.model, t.action]),
  ]);
  const prior = readStore(config, (store) => checkpoint(store, id, plan_id));
  if (args.plan_id)
    requireThat(args.plan_id === plan_id, 'Plan changed. Review a new offline plan before submitting.');
  const costs = steps.map(({ target: t }) =>
    t.op.cost_usd === undefined ? undefined : toMicros(t.op.cost_usd),
  );
  const total = knownMicros(costs);
  const unknown = costs.filter((cost) => cost === undefined).length;
  const cross_profile_steps: number[] = [];
  const summary = [];
  for (const [index, { target: t, from }] of steps.entries()) {
    signal.throwIfAborted();
    if (from) {
      const source = steps[from - 1]?.target;
      requireThat(
        from <= index && source && medium(source.action) === 'image',
        'image_from must refer to an earlier image step.',
      );
      if (source.name !== t.name) cross_profile_steps.push(index + 1);
    }
    summary.push({
      step: index + 1,
      profile: t.name,
      model: t.model,
      capability: t.action,
      image_from: from,
      estimated_usd: t.op.cost_usd ?? null,
    });
  }
  // Check the entire unsubmitted suffix together. A later step must not prevent
  // retrieval of a job that the provider already accepted.
  async function preflight(state: Checkpoint) {
    if (state.stopped || state.uncertain) return;
    let remaining = 0;
    const start = state.steps.length + (state.task_id ? 1 : 0);
    for (const [index, { target: t, args: input }] of steps.entries()) {
      if (index < start) continue;
      signal.throwIfAborted();
      try {
        await authHeaders(t.name, t.profile);
        await outputFolder(root, outputFor(cfg, medium(t.action)), false);
        if (cfg.budget)
          readStore(config, (store) =>
            checkLimits(cfg, t, 1, variablesFor(t, input).duration, store, Date.now(), remaining),
          );
        remaining += costs[index] ?? 0;
      } catch (error) {
        if (!start) throw error;
        return {
          blocked_step: index + 1,
          error_code: error instanceof LimitError ? error.code : 'local_check_failed',
          errors: [safeError(error)],
        };
      }
    }
  }
  const plan = {
    plan_id,
    cross_profile_steps,
    estimated_usd: unknown ? null : total / 1e6,
    known_usd: total / 1e6,
    unpriced_steps: unknown,
  };
  const budget = (store?: TaskStore) => (cfg.budget ? { ...cfg.budget, ...spending(store) } : undefined);
  if (!args.plan_id) {
    const blocked = await preflight(prior);
    return {
      ...plan,
      ...pendingInfo(prior),
      ...remainingEstimate(prior, costs),
      ...blocked,
      budget: readStore(config, budget),
      status: 'planned',
      submitted: false,
      steps: summary,
      completed_steps: prior.steps.length,
      resume_status: prior.stopped
        ? 'failed'
        : prior.uncertain
          ? 'uncertain'
          : prior.task_id
            ? 'pending'
            : prior.steps.length === steps.length
              ? 'completed'
              : blocked
                ? 'blocked'
                : 'ready',
    };
  }
  if (args.recover_only && !prior.task_id && !prior.stopped && !prior.uncertain)
    return {
      ...plan,
      ...remainingEstimate(prior, costs),
      ...(prior.steps.length === steps.length ? { status: 'completed' } : paused(prior)),
      budget: readStore(config, budget),
      steps: prior.steps,
      submitted: false,
    };
  requireThat(
    args.recover_only || !cross_profile_steps.length || args.allow_cross_profile,
    'Cross-profile transfer requires explicit approval.',
  );
  // A rejected first run should not bind the workflow ID to an unusable plan.
  const fresh = !prior.task_id && !prior.steps.length;
  if (fresh && !args.recover_only) await preflight(prior);
  const store = new TaskStore(config);
  let submitted = false;
  try {
    const lock = claim(store, id, plan_id);
    const { state } = lock;
    const result = (status: string, extra: Record<string, unknown> = {}) => ({
      ...plan,
      status,
      budget: budget(store),
      submitted,
      steps: state.steps,
      ...pendingInfo(state),
      ...remainingEstimate(state, costs),
      ...extra,
    });
    try {
      if (state.stopped)
        return result('failed', {
          failed_step: state.steps.length + 1,
          next_action: 'check_provider_history',
          errors: ['Task failed, was cancelled or expired. Check saved files and provider history.'],
        });
      if (state.uncertain) return result('uncertain', { next_action: 'check_provider_history' });
      if (state.task_id && (state.next_poll_at ?? 0) > Date.now()) return result('pending');
      let checked = fresh && !state.task_id && !state.steps.length;
      for (const [index, { target, args: input, from }] of steps.entries()) {
        if (index < state.steps.length) continue;
        if (args.recover_only && !state.task_id) return result('paused', paused(state));
        if (!state.task_id && !checked) {
          const blocked = await preflight(state);
          if (blocked)
            return result('failed', {
              ...blocked,
              failed_step: blocked.blocked_step,
              next_action: blocked.error_code === 'local_check_failed' ? 'check_step' : 'check_budget',
            });
          checked = true;
        }
        signal.throwIfAborted();
        requireThat(
          digest(await loadConfig(config)) === digest(cfg),
          'Configuration changed. Review the workflow.',
        );
        let files: FileInput[] | undefined;
        if (from && !state.task_id) {
          const source = state.steps[from - 1];
          requireThat(source?.checksum, 'Previous image is unavailable.');
          files = await readInputs(root, [imageReference(root, cfg, source.asset_id)], cfg.output);
          requireThat(
            files[0] && createHash('sha256').update(files[0].data).digest('hex') === source.checksum,
            'Previous image changed. Review the output before uploading.',
          );
        }
        const trace = new Trace();
        const session = new Session(config, root, trace, cfg.history_days, digest([id, index]));
        const runner = new Runner(session, cfg, network, files, knownMicros(costs.slice(index + 1)));
        let limit: LimitError | undefined;
        try {
          if (state.task_id)
            await runner.resume(
              'media_get_task',
              { task_id: state.task_id, wait: false, preview: false },
              signal,
            );
          else {
            // A crash after the POST must never turn into a second paid submission.
            state.uncertain = true;
            lock.save();
            await runner.generate(target.action, { ...input, request_id: digest([id, index]) }, signal);
          }
        } catch (e) {
          if (e instanceof LimitError) limit = e;
          trace.errors.push(safeError(e));
        } finally {
          if (trace.errors.length) trace.status = 'failed';
          session.close();
          submitted ||= trace.submitted;
        }
        if (trace.status === 'cancelled')
          trace.errors.push('Provider confirmed cancellation. Check billing separately.');
        if (trace.errors.length) {
          if (!trace.submitted && !trace.duplicate) state.uncertain = false;
          if (
            state.task_id &&
            !store.db
              .prepare('SELECT 1 FROM receipts WHERE code=? AND expires>?')
              .get(state.task_id, Date.now())
          ) {
            delete state.task_id;
            state.stopped = true;
          }
          if (trace.receipts.size === 1) {
            delete state.stopped;
            const [receipt] = trace.receipts;
            if (state.task_id !== receipt) {
              delete state.content_pending;
              delete state.progress;
              delete state.next_poll_at;
            } else if (trace.contentPending) {
              state.content_pending = true;
              delete state.progress;
            }
            state.task_id = receipt;
            if (trace.retryAt) state.next_poll_at = trace.retryAt;
            state.uncertain = false;
          }
          lock.save();
          return result(state.uncertain ? 'uncertain' : 'failed', {
            failed_step: index + 1,
            errors: trace.errors,
            error_code: trace.providerFailed ? 'provider_failed' : limit?.code,
            receipts: [...trace.receipts],
            next_action: limit
              ? limit.code === 'profile_busy'
                ? 'check_active_requests'
                : 'check_budget'
              : state.uncertain || state.stopped
                ? 'check_provider_history'
                : state.task_id
                  ? 'resume_workflow'
                  : 'check_step',
          });
        }
        if (trace.status === 'pending' && trace.taskId) {
          state.task_id = trace.taskId;
          state.content_pending = trace.contentPending || undefined;
          state.progress = trace.contentPending ? undefined : (trace.progress ?? state.progress);
          state.uncertain = false;
          state.next_poll_at = Date.now() + (trace.pollAfter ?? 3) * 1000;
          lock.save();
          return result('pending', { poll_after_seconds: trace.pollAfter });
        }
        const saved = trace.saved[0];
        requireThat(saved, 'No workflow result saved. Check existing outputs.');
        const done: Done = {
          status: 'completed',
          asset_id: saved.asset_id,
          relative_path: saved.relative_path,
        };
        if (medium(target.action) === 'image' && steps.some((s) => s.from === index + 1)) {
          const [file] = await readInputs(root, [saved.relative_path]);
          requireThat(file, 'Missing workflow output.');
          done.checksum = createHash('sha256').update(file.data).digest('hex');
        }
        state.steps.push(done);
        delete state.content_pending;
        delete state.task_id;
        delete state.next_poll_at;
        delete state.progress;
        delete state.uncertain;
        lock.save();
      }
      return result('completed');
    } catch (e) {
      return result(state.uncertain ? 'uncertain' : 'failed', {
        errors: [safeError(e)],
        next_action: state.uncertain ? 'check_provider_history' : 'check_step',
        failed_step: state.steps.length + 1,
      });
    } finally {
      lock.release();
    }
  } finally {
    store.close();
  }
}
