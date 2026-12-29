import { setTimeout as delay } from 'node:timers/promises';
import { acceptsImages } from '../core/capabilities.js';
import {
  type Action,
  type Config,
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
import { deliver, redownload } from '../media/delivery.js';
import { readInputs } from '../media/files.js';
import {
  assets,
  endpoint,
  type FileInput,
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
import { expectedOutput, mediaLimit, recordFor, type Session, ttl } from './session.js';
import type { Claim } from './store.js';

export class Runner {
  constructor(
    readonly session: Session,
    readonly cfg: Config,
    readonly network?: Network,
    private readonly references?: FileInput[],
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
    const common = { headers, out, kind, limit: mediaLimit(t) };
    let ticket = existing;
    let response: ResponseData = {};
    let job = existing?.entry.value ?? '';
    let pollUrl = existing?.entry.pollUrl;
    try {
      if (!existing) {
        trace.mark('Prepare provider request');
        const url = submissionEndpoint(t, args);
        const paths = args.images ?? (args.image ? [args.image] : []);
        const uploads = acceptsImages(action)
          ? (this.references ?? (await readInputs(session.root, paths)))
          : [];
        const body = await prepare(t, args, uploads);
        signal.throwIfAborted();
        try {
          response = await client.call({
            ...common,
            method: 'POST',
            url,
            body,
          });
        } finally {
          if (trace.submitted) session.log(t, n);
        }
        if (poll) {
          job = jobId(response.json, poll);
          if (poll.routing === 'bfl') pollUrl = pollEndpoint(t, job, select(response.json, 'polling_url'));
          trace.mark('Store job receipt');
          ticket = await session.track(
            { ...recordFor(t, out, n, 'poll', job, session.history), pollUrl },
            ttl(t),
          );
        }
      }
      if (poll) {
        if (cancel) {
          const spec = poll.cancel;
          requireThat(spec && ticket, 'This provider does not support cancellation.');
          const descriptor = recordFor(t, out, n, 'poll', job);
          requireThat(
            ticket.entry.cancelEndpoint === descriptor.cancelEndpoint,
            'Cancellation configuration changed. Restore the original profile.',
          );
          await client.call({
            ...common,
            method: spec.method,
            url: endpoint(profile, spec.path, job),
            cancel: true,
          });
          session.retire(ticket);
          trace.status = 'cancelled';
          return;
        }
        requireThat((poll.routing === 'bfl') === Boolean(pollUrl), 'Original poll routing changed.');
        const query = pollEndpoint(t, job, pollUrl);
        const wait = args.wait ?? kind === 'image';
        const pending = () => {
          trace.taskId = ticket?.code;
          trace.status = 'pending';
          trace.pollAfter = poll.interval;
        };
        if (!wait && !existing && ticket) {
          pending();
          return;
        }
        while (true) {
          if (wait || !existing) {
            trace.mark('Waiting for next poll');
            await delay(poll.interval * 1000, undefined, { signal });
          }
          response = await client.call({
            ...common,
            method: 'GET',
            url: query,
          });
          trace.mark('Check existing job state');
          const state = stateOf(response.json, poll);
          if (state === 'failed') {
            if (ticket) session.retire(ticket);
            fail('Provider marked this task failed or cancelled.');
          }
          if (state === 'ready') break;
          if (!wait && ticket) {
            const progress = poll.progress ? select(response.json, poll.progress) : undefined;
            const scale = poll.progress_scale === 'fraction' ? 100 : 1;
            if (typeof progress === 'number' && progress >= 0 && progress * scale <= 100)
              trace.progress = Math.round(progress * scale * 100) / 100;
            pending();
            return;
          }
        }
        if (poll.content_path) {
          response = await client.call({
            ...common,
            method: 'GET',
            url: endpoint(profile, poll.content_path, job),
          });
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
    const t = resolveModel(this.cfg, action, args);
    validateReferenceCount(t, this.references?.length ?? args.images?.length ?? (args.image ? 1 : 0));
    if (this.cfg.version === 2) validateControls(t, args);
    variablesFor(t, args);
    const out = await outputFolder(this.session.root, outputFor(this.cfg, medium(action)), true);
    await this.runTimed(t, args, signal, out);
  }
  async resume(tool: ToolName, args: Arguments, signal: AbortSignal) {
    const cancel = tool === 'media_cancel_task';
    const claim = await this.session.take(args.receipt ?? args.task_id ?? '');
    const { entry } = claim;
    const out = await outputFolder(this.session.root, expectedOutput(this.cfg, claim), false);
    requireThat(
      entry.output === out,
      'Output directory changed. Restore the original output configuration.',
    );
    if (!cancel) await outputFolder(this.session.root, expectedOutput(this.cfg, claim), true);
    if (entry.kind === 'download') {
      requireThat(!cancel, 'A download receipt cannot cancel a provider job.');
      return redownload(
        this.session,
        claim,
        args.preview ?? true,
        AbortSignal.any([signal, AbortSignal.timeout(480000)]),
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
