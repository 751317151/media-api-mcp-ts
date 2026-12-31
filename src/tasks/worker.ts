import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../core/config.js';
import { workspace } from '../core/workspace.js';
import { Gateway } from '../gateway.js';
import { dueTasks } from './directory.js';

// Never submit or cancel work. One pass snapshots IDs before downloads can retire rows.
export async function runWorker(project: string, config: string, signal: AbortSignal, once = false) {
  const root = await workspace(project, { config });
  const { max_concurrency: capacity } = await loadConfig(config);
  const ctx = { config, roots: [pathToFileURL(root).href], signal };
  const gateway = new Gateway({ respectPollInterval: true });
  const retry = new Map<string, { after: number; attempt: number; expires: number }>();
  const totals = { completed: 0, pending: 0, failed: 0 };
  let cancelled = 0;
  const running = new Map<string, Promise<void>>();
  let wake: (() => void) | undefined;
  async function recover(task_id: string, expires: number) {
    const result = await gateway
      .call('media_get_task', { task_id, wait: false, preview: false }, ctx)
      .catch(() => undefined);
    if (signal.aborted) return;
    if (!result || result.isError) {
      const attempt = (retry.get(task_id)?.attempt ?? 0) + 1;
      retry.set(task_id, {
        expires,
        attempt,
        after: Date.now() + Math.min(300000, 5000 * 2 ** Math.min(attempt, 6)),
      });
      totals.failed++;
    } else if (result.structuredContent?.status === 'pending') {
      totals.pending++;
      retry.set(task_id, {
        expires,
        attempt: 0,
        after: Date.now() + 1000 * Number(result.structuredContent.poll_after_seconds ?? 3),
      });
    } else {
      if (result.structuredContent?.status === 'cancelled') cancelled++;
      else totals.completed++;
      retry.delete(task_id);
    }
  }
  try {
    while (!signal.aborted) {
      const now = Date.now();
      // 未到服务商轮询时间的回执不在本轮快照中。本地退避独立保留至成功或回执过期。
      for (const [id, entry] of retry)
        if (entry.expires <= now || (!entry.attempt && entry.after <= now)) retry.delete(id);
      const due = dueTasks(config, root, now);
      for (const { task_id, expires } of due) {
        if (running.has(task_id) || (retry.get(task_id)?.after ?? 0) > now) continue;
        if (running.size >= capacity)
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        if (signal.aborted) break;
        if (expires <= Date.now()) continue;
        const job = recover(task_id, expires).finally(() => {
          running.delete(task_id);
          wake?.();
          wake = undefined;
        });
        running.set(task_id, job);
      }
      if (once || signal.aborted) break;
      await delay(1000, undefined, { signal }).catch((e) => {
        if (!signal.aborted) throw e;
      });
    }
  } finally {
    await Promise.all(running.values());
  }
  return cancelled ? { ...totals, cancelled } : totals;
}
