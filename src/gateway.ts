import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { type Config, configPath, loadConfig } from './core/config.js';
import { Problem, requireThat, safeError } from './core/errors.js';
import { Trace } from './core/trace.js';
import type { Network } from './core/transport.js';
import { type Context, workspace } from './core/workspace.js';
import { getAsset, listAssets } from './media/catalog.js';
import type { FileInput } from './providers/adapter.js';
import { listTasks, readTags, setTags, setTagsBatch } from './tasks/directory.js';
import { LimitError, usageReport } from './tasks/limits.js';
import { historyWithAssets, provenance } from './tasks/provenance.js';
import { cancelBindings } from './tasks/routes.js';
import { Runner, validateRequest } from './tasks/runner.js';
import { discover, Session, status } from './tasks/session.js';
import { readStore } from './tasks/store.js';
import { workflow } from './tasks/workflow.js';
import { type Arguments, generationTools, inputs, parseTool, type ToolName } from './tools.js';

function local(info: Record<string, unknown>, isError = false): CallToolResult {
  return {
    isError,
    structuredContent: info,
    content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
  };
}
function failureInfo(trace: Trace) {
  if (trace.providerFailed) return { error_code: 'provider_failed', next_action: 'check_provider_history' };
  if (trace.duplicate)
    return {
      error_code: trace.duplicate,
      original_submission_status: trace.originalStatus,
      next_action: 'check_history',
    };
  if (trace.receipts.size)
    return {
      error_code: trace.saved.length ? 'partial_result' : 'recoverable',
      next_action: 'check_receipts',
    };
  if (trace.saved.length) return { error_code: 'partial_result', next_action: 'check_files' };
  if (trace.submitted) return { error_code: 'submission_uncertain', next_action: 'check_provider_history' };
  return { error_code: 'local_check_failed', next_action: 'check_inputs' };
}
function finished(trace: Trace): CallToolResult {
  const files = trace.saved.map((item) => item.path);
  const receipts = [...trace.receipts];
  const isError = trace.errors.length > 0;
  const lines = [
    trace.status === 'pending' && trace.contentPending
      ? `Generation completed. Fetch the result with ${trace.taskId} after ${trace.pollAfter} seconds.`
      : trace.status === 'pending'
        ? `Task pending. Query ${trace.taskId} after ${trace.pollAfter} seconds.`
        : trace.status === 'cancelled'
          ? 'Provider confirmed cancellation. Check billing separately.'
          : trace.providerFailed
            ? 'Provider reported task failure. Check provider history and billing.'
            : `Saved ${files.length} file(s).`,
  ];
  for (const file of trace.saved)
    lines.push(
      `${file.width ? `${file.width}x${file.height}` : file.mime}  ${file.path} (relative_path: ${file.relative_path})`,
    );
  lines.push(...trace.errors, ...trace.warnings);
  const retryAfter = isError && receipts.length ? Math.ceil(((trace.retryAt ?? 0) - Date.now()) / 1000) : 0;
  if (retryAfter > 0) lines.push(`Wait at least ${retryAfter} seconds before recovery.`);
  if (receipts.length && trace.status !== 'pending')
    lines.push(`Use media_recover in this project for ${receipts.join(', ')}.`);
  if (isError && trace.submitted)
    lines.push('Submission attempted. Check provider history. Do not resubmit automatically.');
  lines.push(`Elapsed ${trace.elapsed()}.`);
  const content: CallToolResult['content'] = [{ type: 'text', text: lines.join('\n') }];
  for (const f of trace.saved)
    if (f.preview) content.push({ type: 'image', mimeType: 'image/jpeg', data: f.preview });
  return {
    isError,
    content,
    structuredContent: {
      files,
      receipts,
      submitted: trace.submitted,
      ...trace.selection,
      ...(isError ? failureInfo(trace) : {}),
      ...(retryAfter > 0 ? { retry_after_seconds: retryAfter } : {}),
      ...(trace.errorField ? { error_field: trace.errorField } : {}),
      events: trace.events,
      errors: trace.errors,
      warnings: trace.warnings,
      status: trace.status,
      ...(trace.contentPending && trace.taskId ? { content_pending: true } : {}),
      ...(trace.taskId
        ? { task_id: trace.taskId, poll_after_seconds: trace.pollAfter, progress: trace.progress }
        : {}),
      media: trace.saved.map(({ preview: _, ...other }) => other),
    },
  };
}
/** The authenticated console binds inspected images to the exact settings the user confirmed. */
interface Upload {
  settings: Config;
  files: FileInput[];
  onDispatch?: () => void;
}
/** Shared by stdio, the optional HTTP transport and the local console. */
export class Gateway {
  private active = 0;
  private readonly waiters = new Set<() => void>();
  constructor(private readonly options: { network?: Network; respectPollInterval?: boolean } = {}) {}
  private async acquire(limit: number, signal: AbortSignal) {
    signal.throwIfAborted();
    while (this.active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          this.waiters.delete(resume);
          signal.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          this.waiters.delete(resume);
          reject(signal.reason);
        };
        this.waiters.add(resume);
        signal.addEventListener('abort', abort, { once: true });
      });
      if (signal.aborted) {
        this.waiters.values().next().value?.();
        signal.throwIfAborted();
      }
    }
    this.active++;
    return () => {
      this.active--;
      this.waiters.values().next().value?.();
    };
  }
  // The console validates a whole selection against one workspace before taking the SQLite write lock.
  async tagAssets(ids: string[], tags: string[], ctx: Context) {
    const config = configPath(ctx.config);
    const cfg = await loadConfig(config);
    const root = await workspace(undefined, ctx);
    const signal = ctx.signal ?? new AbortController().signal;
    const assets = [...new Set(ids)];
    // 完整校验会解码图片。每批最多同时处理两项，且与其他请求共用并发额度。
    const width = Math.min(2, cfg.max_concurrency);
    const validate = async (id: string) => {
      const release = await this.acquire(cfg.max_concurrency, signal);
      try {
        await getAsset(root, cfg, id, false);
      } finally {
        release();
      }
    };
    for (let start = 0; start < assets.length; start += width) {
      signal.throwIfAborted();
      const batch = await Promise.allSettled(assets.slice(start, start + width).map(validate));
      const failed = batch.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
    signal.throwIfAborted();
    const saved = setTagsBatch(config, root, assets, tags, cfg);
    return assets.map((asset_id) => ({ asset_id, tags: saved }));
  }
  async call(name: string, input: unknown, ctx: Context = {}, upload?: Upload): Promise<CallToolResult> {
    const trace = new Trace();
    let session: Session | undefined;
    let validating = false;
    let release: (() => void) | undefined;
    try {
      // Browser edits pass inspected bytes separately. Never synthesize a user-controlled path.
      let [tool, args]: readonly [ToolName, Arguments] =
        upload && name === 'media_edit_image'
          ? (['media_edit_image', inputs.media_edit_image.omit({ images: true }).parse(input)] as const)
          : parseTool(name, input);
      validating = tool === 'media_validate_request';
      if (validating) [tool, args] = parseTool(args.tool ?? '', args.arguments);
      const hasFiles = !!upload?.files.length;
      if (upload)
        requireThat(
          !('image' in args && args.image) &&
            !('images' in args && args.images) &&
            (tool === 'media_generate_image' ||
              tool === 'media_generate_video' ||
              (tool === 'media_edit_image' ? hasFiles : !hasFiles && !!generationTools[tool])),
          'Invalid test input.',
        );
      const config = configPath(ctx.config);
      const cfg = upload?.settings ?? (await loadConfig(config));
      if (tool === 'media_list_models') return local(await discover(cfg, args));
      if (tool === 'media_status') {
        const result = await status(cfg, config, args, ctx);
        return local(result.info, result.error);
      }
      if (tool === 'media_usage')
        return local(
          readStore(config, (store) => ({
            budget: cfg.budget ?? null,
            ...usageReport(cfg.budget, store),
          })),
        );
      const root = await workspace(args.project_dir, ctx);
      if (tool === 'media_list_tasks') return local(listTasks(config, root, args, cancelBindings(cfg)));
      if (tool === 'media_history') return local(await historyWithAssets(config, root, cfg, args.limit));
      const signal = ctx.signal ?? new AbortController().signal;
      let action = generationTools[tool];
      if (action === 'image' && (hasFiles || args.image || args.images)) action = 'image_to_image';
      if (action === 'video' && (hasFiles || args.image)) action = 'image_video';
      release = await this.acquire(cfg.max_concurrency, signal);
      if (tool === 'media_plan_workflow' || tool === 'media_run_workflow') {
        const result = await workflow(root, config, cfg, args, signal, this.options.network);
        return local(result, result.status === 'failed' || result.status === 'uncertain');
      }
      if (tool === 'media_list_assets')
        return local(await listAssets(root, cfg, args, readTags(config, root, undefined, cfg), signal));
      if (tool === 'media_get_asset' || tool === 'media_set_asset_tags') {
        const { preview, ...item } = await getAsset(root, cfg, args.asset_id ?? '', args.preview ?? false);
        if (tool === 'media_set_asset_tags')
          return local(setTags(config, root, item.asset_id, args.tags ?? [], cfg));
        const response = local({
          ...item,
          provenance: await provenance(config, root, cfg, item.asset_id),
          tags: readTags(config, root, item.asset_id, cfg).get(item.asset_id) ?? [],
        });
        if (preview) response.content.push({ type: 'image', mimeType: 'image/jpeg', data: preview });
        return response;
      }
      if (validating) {
        requireThat(action && !upload, 'Choose a generation tool to validate.');
        return local(await validateRequest(root, cfg, action, args, config));
      }
      session = new Session(config, root, trace, cfg.history_days);
      const runner = new Runner(session, cfg, this.options.network, upload?.files, 0, upload?.onDispatch);
      if (action) await runner.generate(action, args, signal);
      else await runner.resume(tool, args, signal, this.options.respectPollInterval);
    } catch (e) {
      if (e instanceof LimitError && !validating)
        return local(
          {
            submitted: false,
            status: 'failed',
            error_code: e.code,
            next_action: e.code === 'profile_busy' ? 'check_active_requests' : 'check_budget',
            error_field: e.field,
            errors: [e.message],
            warnings: [],
            files: [],
            media: [],
            receipts: [],
          },
          true,
        );
      if (e instanceof Problem && !trace.submitted) trace.errorField = e.field;
      if (name === 'media_validate_request')
        return local(
          {
            valid: false,
            ...(e instanceof LimitError ? e.quote : {}),
            submitted: false,
            error_code: e instanceof LimitError ? e.code : 'validation_failed',
            error_field: validating
              ? trace.errorField
                ? `arguments.${trace.errorField}`
                : 'arguments'
              : trace.errorField,
            next_action: 'check_inputs',
            errors: [safeError(e)],
          },
          true,
        );
      trace.errors.push(trace.events.length ? trace.detail(e) : safeError(e));
    } finally {
      if (trace.errors.length) trace.status = trace.saved.length ? 'partial' : 'failed';
      session?.close();
      release?.();
    }
    return finished(trace);
  }
}
