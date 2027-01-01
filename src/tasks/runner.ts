import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptsImages } from '../core/capabilities.js';
import {
  type Action,
  type Config,
  maxInputImages,
  medium,
  operation,
  outputFor,
  resolveModel,
  type Target,
} from '../core/config.js';
import { authHeaders } from '../core/credentials.js';
import { fail, requireThat } from '../core/errors.js';
import { type Network, ProviderClient, type ResponseData } from '../core/transport.js';
import { discard, outputFolder } from '../core/workspace.js';
import { imageReference } from '../media/catalog.js';
import { deliver, redownload } from '../media/delivery.js';
import { readInputs } from '../media/files.js';
import {
  assets,
  controlsFor,
  endpoint,
  type FileInput,
  isCancelled,
  jobId,
  prepare,
  select,
  stateOf,
  validateControls,
  validateReferenceCount,
  variablesFor,
} from '../providers/adapter.js';
import { pollEndpoint, submissionEndpoint } from '../providers/endpoints.js';
import type { Arguments, ToolName } from '../tools.js';
import { quoteRequest, reserveLimits } from './limits.js';
import { expectedOutput, mediaLimit, recordFor, type Session, ttl } from './session.js';
import type { Claim } from './store.js';

// 下载恢复的总超时（毫秒）。与服务商生成请求的 timeout 分开，避免下载大文件被误判超时。
const DOWNLOAD_TIMEOUT_MS = 480_000;

export function generationTarget(cfg: Config, action: Action, args: Arguments, count?: number) {
  const t = resolveModel(cfg, action, args);
  validateReferenceCount(t, count ?? args.images?.length ?? (args.image ? 1 : 0));
  if (cfg.version === 2) validateControls(t, args);
  variablesFor(t, args);
  return t;
}
async function prepareSubmission(
  root: string,
  cfg: Config,
  t: Target,
  args: Arguments,
  references?: FileInput[],
) {
  const url = submissionEndpoint(t, args);
  const paths = args.images ?? (args.image ? [args.image] : []);
  const uploads = acceptsImages(t.action)
    ? (references ??
      (await readInputs(
        root,
        paths.map((p) => imageReference(root, cfg, p)),
        cfg.output,
      )))
    : [];
  const body = await prepare(t, args, uploads);
  return { url, body, uploads };
}

export async function validateRequest(
  root: string,
  cfg: Config,
  action: Action,
  args: Arguments,
  config: string,
) {
  const t = generationTarget(cfg, action, args);
  const output = outputFor(cfg, medium(action));
  await outputFolder(root, output, false);
  await authHeaders(t.name, t.profile);
  const { uploads } = await prepareSubmission(root, cfg, t, args);
  const controls = controlsFor(t.op, action);
  return {
    valid: true,
    ...quoteRequest(config, cfg, t, args.n ?? 1, variablesFor(t, args).duration),
    submitted: false,
    capability: action,
    profile: t.name,
    model: t.model,
    selection_reason: t.selection_reason,
    transport: t.op.transport,
    async: Boolean(t.op.poll),
    provider_idempotency: Boolean(t.op.idempotency_header && args.request_id),
    max_input_images: maxInputImages(t.op, action),
    controls,
    sizes: controls.includes('size')
      ? (t.settings?.sizes ?? (medium(action) === 'video' ? t.profile.videos?.sizes : undefined))
      : undefined,
    voices: t.settings?.voices,
    max_count: controls.includes('n') ? t.profile.images?.max_count : 1,
    prompt_max: t.op.prompt_max ?? 12000,
    input_images: uploads.length,
    input_bytes: uploads.reduce((sum, file) => sum + file.data.length, 0),
    requested: args.n ?? 1,
    output,
  };
}

export class Runner {
  constructor(
    readonly session: Session,
    readonly cfg: Config,
    readonly network?: Network,
    private readonly references?: FileInput[],
    private readonly laterStepMicros = 0,
    private readonly onDispatch?: () => void,
  ) {}
  private async execute(
    t: Target,
    out: string,
    args: Arguments,
    signal: AbortSignal,
    existing?: Claim,
    cancel = false,
  ) {
    const { session } = this;
    const { trace } = session;
    const { profile, op, action } = t;
    const poll = op.poll;
    const headers = { ...profile.headers, ...(await authHeaders(t.name, profile)) };
    const kind = medium(action);
    const n = existing?.entry.n ?? args.n ?? 1;
    const client = new ProviderClient(trace, signal);
    let ticket = existing;
    const common = {
      headers,
      out,
      kind,
      limit: mediaLimit(t),
      onRetryAfter: (until: number) => session.defer(ticket, until),
    };
    let response: ResponseData = {};
    let job = existing?.entry.value ?? '';
    let pollUrl = existing?.entry.pollUrl;
    try {
      if (!existing) {
        trace.mark('Prepare provider request');
        const { url, body, uploads } = await prepareSubmission(
          session.root,
          this.cfg,
          t,
          args,
          this.references,
        );
        signal.throwIfAborted();
        let submissionHeaders = headers;
        const reserveRequest = () => {
          if (args.request_id) {
            // FormData boundaries are random. Hash effective variables and ordered input bytes instead.
            const fingerprint = createHash('sha256')
              .update(
                JSON.stringify([
                  t.name,
                  action,
                  t.model,
                  url,
                  op.transport,
                  op.image_field,
                  op.image_encoding,
                  op.body,
                  variablesFor(t, args),
                  uploads.map((file) => createHash('sha256').update(file.data).digest('hex')),
                ]),
              )
              .digest('hex');
            const key = session.reserve(args.request_id, fingerprint, n, profile.timeout);
            if (op.idempotency_header) submissionHeaders = { ...headers, [op.idempotency_header]: key };
          }
        };
        let reconcile: ReturnType<typeof reserveLimits>;
        if (args.request_id || this.cfg.budget || t.profile.max_concurrency) {
          const store = session.store;
          requireThat(store, 'Local storage unavailable. Cannot enforce limits.');
          reconcile = store.transaction(() => {
            reserveRequest();
            return reserveLimits(
              store,
              this.cfg,
              t,
              n,
              variablesFor(t, args).duration,
              this.laterStepMicros,
            );
          });
        }
        let imagePrompt: string | undefined;
        try {
          response = await client.call({
            ...common,
            method: 'POST',
            onDispatch: () => {
              session.stage('waiting');
              this.onDispatch?.();
            },
            headers: submissionHeaders,
            url,
            body,
          });
          if (kind === 'image') imagePrompt = args.prompt?.trim();
        } finally {
          try {
            reconcile?.(trace.submitted);
          } catch {
            trace.warn('Check local budget reservations before retrying.');
          }
          if (trace.submitted) await session.log(t, n, uploads, imagePrompt);
        }
        if (poll) {
          job = jobId(response.json, poll);
          if (poll.routing === 'bfl') pollUrl = pollEndpoint(t, job, select(response.json, 'polling_url'));
          trace.mark('Store job receipt');
          ticket = await session.track(
            { ...recordFor(t, out, n, 'poll', job, session.history), pollUrl },
            ttl(t),
            undefined,
            response.retryAt,
          );
        }
      }
      if (poll) {
        const schedulePoll = (claim: Claim) => {
          try {
            session.store?.progress(claim.code, poll.interval, trace.progress);
          } catch {
            trace.warn('Could not save polling progress.');
          }
        };
        const pending = () => {
          trace.taskId = ticket?.code;
          trace.status = 'pending';
          trace.pollAfter = Math.max(
            poll.interval,
            Math.ceil(((response.retryAt ?? 0) - Date.now()) / 1000),
          );
        };
        if (cancel) {
          const spec = poll.cancel;
          requireThat(spec && ticket, 'This provider does not support cancellation.');
          const descriptor = recordFor(t, out, n, 'poll', job);
          requireThat(
            ticket.entry.cancelEndpoint === descriptor.cancelEndpoint,
            'Cancellation configuration changed. Restore the original profile.',
          );
          session.beginRecovery(ticket);
          response = await client.call({
            ...common,
            method: spec.method,
            url: endpoint(profile, spec.path, job),
            cancel: true,
          });
          const state = select(response.json, poll.state) ?? select(response.json, 'status');
          const confirmed =
            response.httpStatus === 204 ||
            (response.httpStatus !== 202 &&
              (typeof state === 'string'
                ? isCancelled(state)
                : select(response.json, 'cancelled') === true ||
                  select(response.json, 'canceled') === true));
          if (confirmed) {
            session.retire(ticket);
            trace.status = 'cancelled';
          } else {
            // Restart the worker interval at acknowledgement, preserving any longer provider deadline.
            schedulePoll(ticket);
            response.retryAt = Math.max(response.retryAt ?? 0, session.store?.retryAt(ticket.code) ?? 0);
            trace.warn('Cancellation not confirmed. Check the existing task before submitting again.');
            pending();
          }
          return;
        }
        requireThat((poll.routing === 'bfl') === Boolean(pollUrl), 'Original poll routing changed.');
        const query = pollEndpoint(t, job, pollUrl);
        if (existing) session.beginRecovery(existing);
        const wait = args.wait ?? kind === 'image';
        if (!wait && !existing && ticket) {
          pending();
          return;
        }
        const deferContent = (claim: Claim) => {
          const minimum = Date.now() + poll.interval * 1000;
          if ((response.retryAt ?? 0) < minimum) {
            response.retryAt = minimum;
            session.defer(claim, minimum);
          }
          pending();
        };
        // Inline results are fetched from the job itself, even after generation has completed.
        while (!poll.content_path || !ticket?.entry.contentReady) {
          const providerWait = (response.retryAt ?? 0) - Date.now();
          if (ticket && providerWait > 5000) {
            pending();
            return;
          }
          if (wait || !existing) {
            trace.mark('Waiting for next poll');
            await delay(Math.max(poll.interval * 1000, providerWait), undefined, { signal });
          }
          response = await client.call({
            ...common,
            method: 'GET',
            url: query,
          });
          trace.mark('Check existing job state');
          const state = stateOf(response.json, poll);
          if (state === 'cancelled' || state === 'failed') {
            if (ticket) session.retire(ticket);
            if (state === 'cancelled') {
              trace.status = 'cancelled';
              return;
            }
            trace.providerFailed = true;
            fail('Provider marked this task failed.');
          }
          if (state === 'ready') break;
          if (ticket) {
            if (ticket.entry.contentReady) {
              deferContent(ticket);
              return;
            }
            const progress = poll.progress ? select(response.json, poll.progress) : undefined;
            const scale = poll.progress_scale === 'fraction' ? 100 : 1;
            if (typeof progress === 'number' && progress >= 0 && progress * scale <= 100)
              trace.progress = Math.round(progress * scale * 100) / 100;
            schedulePoll(ticket);
            if (!wait) {
              pending();
              return;
            }
          }
        }
        // Save completion before parsing or downloading. Missing files can be recovered, never cancelled.
        if (ticket && !ticket.entry.contentReady) {
          ticket.entry.contentReady = true;
          await session.store?.update(ticket);
        }
        trace.contentPending = true;
        trace.progress = undefined;
        if (poll.content_path) {
          const remaining = (response.retryAt ?? 0) - Date.now();
          if (remaining > 0) {
            if (ticket && (!wait || remaining > 5000)) {
              deferContent(ticket);
              return;
            }
            trace.mark('Waiting for provider content');
            await delay(remaining, undefined, { signal });
          }
          session.stage('downloading');
          response = await client.call({
            ...common,
            method: 'GET',
            content: true,
            url: endpoint(profile, poll.content_path, job),
          });
          if (response.httpStatus === 202) {
            requireThat(ticket, 'Content is not ready. Check provider history.');
            deferContent(ticket);
            return;
          }
        }
      }
      trace.mark(`Extract ${kind} results`);
      const items = response.file
        ? [{ file: response.file, position: '' }]
        : assets(response.json, op.result, n);
      await deliver(session, t, out, items, n, args.preview ?? true, signal, ticket, this.network);
    } finally {
      client.close();
      await discard(response.file);
    }
  }
  private async runTimed(
    t: Target,
    args: Arguments,
    signal: AbortSignal,
    out: string,
    claim?: Claim,
    cancel = false,
  ) {
    const timer = AbortSignal.timeout(t.profile.timeout * 1000);
    const combined = AbortSignal.any([signal, timer]);
    try {
      await this.execute(t, out, args, combined, claim, cancel);
    } catch (error) {
      if (combined.aborted) throw combined.reason;
      throw error;
    }
  }
  async generate(action: Action, args: Arguments, signal: AbortSignal) {
    const t = generationTarget(this.cfg, action, args, this.references?.length);
    this.session.trace.selection = {
      profile: t.name,
      model: t.model,
      capability: action,
      selection_reason: t.selection_reason,
    };
    const out = await outputFolder(this.session.root, outputFor(this.cfg, medium(action)), true);
    await this.runTimed(t, args, signal, out);
  }
  async resume(tool: ToolName, args: Arguments, signal: AbortSignal, respectPollInterval = false) {
    const cancel = tool === 'media_cancel_task';
    const claim = await this.session.take(args.receipt ?? args.task_id ?? '', cancel, respectPollInterval);
    if (!claim) return;
    const { entry } = claim;
    const out = await outputFolder(this.session.root, expectedOutput(this.cfg, claim), false);
    requireThat(
      entry.output === out,
      'Output directory changed. Restore the original output configuration.',
    );
    if (!cancel) await outputFolder(this.session.root, expectedOutput(this.cfg, claim), true);
    if (entry.kind === 'download') {
      this.session.beginRecovery(claim);
      return redownload(
        this.session,
        claim,
        args.preview ?? true,
        AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
        this.network,
      );
    }
    const profile = this.cfg.profiles[entry.profile];
    const op = profile && operation(profile, entry.action);
    requireThat(profile && op?.poll, 'Original poll configuration unavailable.');
    const t = { name: entry.profile, action: entry.action, profile, model: entry.model, op };
    const current = recordFor(t, out, entry.n, 'poll', entry.value);
    requireThat(
      current.endpoint === entry.endpoint && current.contentEndpoint === entry.contentEndpoint,
      'Original poll configuration changed.',
    );
    if (entry.covered.length)
      requireThat(
        JSON.stringify(op.result) === JSON.stringify(entry.mapping),
        'Result mapping changed. Restore it to recover a partial batch.',
      );
    await this.runTimed(
      t,
      { ...args, wait: args.wait ?? tool === 'media_recover' },
      signal,
      out,
      claim,
      cancel,
    );
  }
}
