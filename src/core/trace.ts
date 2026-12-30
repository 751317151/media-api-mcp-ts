import type { FileInfo } from '../media/files.js';
import type { Action, SelectionReason } from './config.js';
import { safeError } from './errors.js';
export interface Saved extends FileInfo {
  path: string;
  relative_path: string;
  asset_id: string;
  bytes: number;
}
export class Trace {
  readonly start = performance.now();
  readonly events: string[] = [];
  readonly receipts = new Set<string>();
  readonly saved: Saved[] = [];
  readonly errors: string[] = [];
  readonly warnings: string[] = [];
  submitted = false;
  providerFailed = false;
  selection?: { profile: string; model: string; capability: Action; selection_reason: SelectionReason };
  duplicate?: 'duplicate_request' | 'request_id_conflict';
  originalStatus?: string;
  errorField?: string;
  stage = 'Local checks';
  count = 0;
  taskId?: string;
  contentPending = false;
  progress?: number;
  pollAfter?: number;
  retryAt?: number;
  status: 'pending' | 'completed' | 'failed' | 'cancelled' | 'partial' = 'completed';
  elapsed() {
    return `${((performance.now() - this.start) / 1000).toFixed(2)}s`;
  }
  mark(stage: string) {
    this.stage = stage;
    if (this.events.length < 256) this.events.push(`${this.elapsed()} ${stage}`);
  }
  warn(message: string) {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }
  detail(error: unknown) {
    return `${this.stage} after ${this.elapsed()}, ${this.count} bytes. ${safeError(error)}`;
  }
  child(index: number) {
    const child = new Trace();
    child.mark = (stage) => {
      child.stage = stage;
      if (this.events.length < 256) this.events.push(`${this.elapsed()} #${index} ${stage}`);
    };
    return child;
  }
}
