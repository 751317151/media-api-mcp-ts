import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { type Config, configPath, loadConfig } from './core/config.js';
import { requireThat, safeError } from './core/errors.js';
import { Trace } from './core/trace.js';
import type { Network } from './core/transport.js';
import { type Context, workspace } from './core/workspace.js';
import type { FileInput } from './providers/adapter.js';
import { Runner } from './tasks/runner.js';
import { discover, Session, snapshots, status } from './tasks/session.js';
import { type Arguments, generationTools, inputs, parseTool, type ToolName } from './tools.js';

function local(info: Record<string, unknown>, isError = false): CallToolResult {
  return {
    isError,
    structuredContent: info,
    content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
  };
}
function finished(trace: Trace): CallToolResult {
  const files = trace.saved.map((item) => item.path);
  const receipts = [...trace.receipts];
  const isError = trace.errors.length > 0;
  const lines = [
    trace.status === 'pending'
      ? `Task pending. Query ${trace.taskId} after ${trace.pollAfter} seconds.`
      : trace.status === 'cancelled'
        ? 'Provider accepted cancellation. Check billing separately.'
        : `Saved ${files.length} file(s).`,
  ];
  for (const file of trace.saved)
    lines.push(`${file.width ? `${file.width}x${file.height}` : file.mime}  ${file.path}`);
  lines.push(...trace.errors, ...trace.warnings);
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
      events: trace.events,
      errors: trace.errors,
      warnings: trace.warnings,
      status: trace.status,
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
}
/** Shared by stdio, the optional HTTP transport and the local console. */
export class Gateway {
  private active = 0;
  private readonly waiters = new Set<() => void>();
  constructor(private readonly options: { network?: Network } = {}) {}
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
  async call(name: string, input: unknown, ctx: Context = {}, upload?: Upload): Promise<CallToolResult> {
    const trace = new Trace();
    let session: Session | undefined;
    let release: (() => void) | undefined;
    try {
      // Browser edits pass inspected bytes separately. Never synthesize a user-controlled path.
      const [tool, args]: readonly [ToolName, Arguments] =
        upload && name === 'media_edit_image'
          ? (['media_edit_image', inputs.media_edit_image.omit({ images: true }).parse(input)] as const)
          : parseTool(name, input);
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
      const root = await workspace(args.project_dir, ctx);
      if (tool === 'media_history')
        return local(snapshots(config, root, true, args.limit, cfg.history_days));
      const signal = ctx.signal ?? new AbortController().signal;
      let action = generationTools[tool];
      if (action === 'image' && (hasFiles || args.image || args.images)) action = 'image_to_image';
      if (action === 'video' && (hasFiles || args.image)) action = 'image_video';
      release = await this.acquire(cfg.max_concurrency, signal);
      session = new Session(config, root, trace, cfg.history_days);
      const runner = new Runner(session, cfg, this.options.network, upload?.files);
      if (action) await runner.generate(action, args, signal);
      else await runner.resume(tool, args, signal);
    } catch (e) {
      trace.errors.push(trace.events.length ? trace.detail(e) : safeError(e));
    } finally {
      if (trace.errors.length) trace.status = trace.saved.length ? 'partial' : 'failed';
      session?.close();
      release?.();
    }
    return finished(trace);
  }
}
