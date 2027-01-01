import {
  Conflict,
  HistoryConfirmation,
  LockBusy,
  webdavPull,
  webdavPush,
  webdavStatus,
} from './console-state.js';
import { Problem } from './core/errors.js';
import type { AutoStatus, WebDavStatus } from './core/webdav-plan.js';
import { webdavForm } from './core/webdav-settings.js';

type Trigger = 'startup' | 'save';
const retryDelays = [15_000, 30_000, 60_000];

// 只对保存合并和失败重试设置一次性计时器。重试必须沿用原来的传输方向。
export class WebDavAutoSync {
  status?: AutoStatus;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private controller = new AbortController();
  private saveDue = 0;

  constructor(private readonly path: string) {}

  stop() {
    this.controller.abort();
    clearTimeout(this.timer);
  }

  // 更换或清除连接时丢弃旧任务的结果，未开始的上传也不得沿用旧设置。
  reconfigure(form: Awaited<ReturnType<typeof webdavForm>>) {
    const previous = this.running;
    this.stop();
    this.controller = new AbortController();
    this.saveDue = 0;
    this.status =
      form.source !== 'none' && (form.auto_pull || form.auto_push)
        ? { result: 'checking', connection_revision: form.revision }
        : undefined;
    if (!previous) return this.check();
    // 取消传输后，等待原任务释放 .webdav.lock，避免新连接的第一次检查误报占用。
    const signal = this.controller.signal;
    this.running = previous.then(() => {
      if (signal.aborted) return;
      this.running = undefined;
      return this.check();
    });
    return this.running;
  }

  private schedule(delay: number, trigger: Trigger, attempt = 0) {
    clearTimeout(this.timer);
    if (this.controller.signal.aborted) return;
    this.timer = setTimeout(() => void this.check(trigger, attempt), Math.max(0, delay));
    this.timer.unref();
  }

  saved() {
    if (this.status?.result === 'locked') return;
    if ((!this.status && !this.running) || this.controller.signal.aborted) return;
    this.saveDue = Date.now() + 3000;
    this.status = { result: 'scheduled', connection_revision: this.status?.connection_revision };
    this.schedule(3000, 'save');
  }

  unlocked(form: Awaited<ReturnType<typeof webdavForm>>, remote: WebDavStatus) {
    this.stop();
    this.controller = new AbortController();
    this.running = undefined;
    this.saveDue = 0;
    this.status = form.auto_sync
      ? {
          result: remote.review ?? remote.plan ?? 'failed',
          checked_at: Date.now(),
          remote,
          connection_revision: form.revision,
        }
      : undefined;
  }

  manual(remote: WebDavStatus) {
    if ((!this.status && !this.running) || this.controller.signal.aborted) return;
    clearTimeout(this.timer);
    this.saveDue = 0;
    this.status = {
      result: remote.plan ?? 'failed',
      checked_at: Date.now(),
      remote,
      connection_revision: this.status?.connection_revision,
    };
  }

  check(trigger: Trigger = 'startup', attempt = 0): Promise<void> {
    if (this.controller.signal.aborted || (trigger === 'save' && this.status?.result === 'locked'))
      return Promise.resolve();
    const remaining = this.saveDue - Date.now();
    if (remaining > 0) {
      this.schedule(remaining, 'save');
      return Promise.resolve();
    }
    if (this.running) return this.running;
    clearTimeout(this.timer);
    const event = this.saveDue ? 'save' : trigger;
    this.saveDue = 0;
    const signal = this.controller.signal;
    this.running = this.run(signal, event, attempt).finally(() => {
      if (signal.aborted) return;
      this.running = undefined;
      // 传输中又保存过配置，等最后一次修改稳定后重新判断，不能漏掉最新的版本。
      if (this.saveDue) this.schedule(this.saveDue - Date.now(), 'save');
    });
    return this.running;
  }

  private publish(status: AutoStatus, trigger: Trigger, attempt: number) {
    const checked_at = Date.now();
    this.status = { ...status, checked_at };
    if (status.result !== 'retry') return;
    const delay = retryDelays[attempt];
    if (delay === undefined) {
      this.status.result = 'failed';
      return;
    }
    this.status.retry_at = checked_at + delay;
    this.schedule(delay, trigger, attempt + 1);
  }

  private async run(signal: AbortSignal, trigger: Trigger, attempt: number) {
    // 手动同步或保存会替换状态。此前发出的检查不能再启动传输或覆盖新结果。
    const initial = this.status;
    const obsolete = () => signal.aborted || this.status !== initial;
    let connection_revision: string | undefined;
    let remote: WebDavStatus | undefined;
    let result: AutoStatus['result'];
    try {
      const form = await webdavForm(this.path);
      if (obsolete()) return;
      connection_revision = form.revision;
      if (form.source === 'none' || (!form.auto_pull && !form.auto_push)) {
        this.status = undefined;
        return;
      }
      // 别的进程已切换连接，旧连接排队的保存或重试不应发往新的目标。
      if (
        (initial?.result === 'scheduled' || attempt > 0) &&
        initial?.connection_revision &&
        initial.connection_revision !== form.revision
      ) {
        this.status = { result: 'conflict', connection_revision, checked_at: Date.now() };
        return;
      }
      remote = await webdavStatus(
        this.path,
        form.revision,
        signal,
        trigger === 'startup' && form.auto_pull ? 'pullIfSafe' : 'status',
      );
      if (obsolete()) return;
      result = remote.plan ?? 'retry';
      const auto = { signal, etag: remote.etag ?? null, sync_revision: remote.sync_revision };
      if (
        trigger === 'save' &&
        form.auto_push &&
        remote.local_revision &&
        (result === 'push' || result === 'first_upload')
      ) {
        remote = await webdavPush(this.path, remote.local_revision, false, form.revision, auto);
        result = remote.unlock ? 'locked' : remote.error ? 'retry' : 'pushed';
      } else if (trigger === 'startup' && form.auto_pull && remote.local_revision && result === 'pull') {
        remote = await webdavPull(this.path, remote.local_revision, undefined, form.revision, auto);
        result = remote.unlock ? 'locked' : remote.error ? 'retry' : 'pulled';
      }
    } catch (error) {
      if (error instanceof HistoryConfirmation) result = 'history';
      else if (error instanceof Problem && error.code === 'webdav_locked') {
        result = 'locked';
        remote = await webdavStatus(this.path, connection_revision, signal).catch(() => undefined);
      } else if (error instanceof Problem && error.code === 'webdav_secret') result = 'secret_error';
      else if (error instanceof Problem && error.code === 'webdav_credentials') result = 'credentials';
      // LockBusy 继承 Conflict，必须先处理可重试的锁占用。
      else if (error instanceof LockBusy) result = 'retry';
      else if (
        error instanceof Conflict ||
        (error instanceof Problem &&
          (error.code === 'webdav_conflict' || error.code === 'webdav_settings_changed'))
      )
        result = 'conflict';
      else result = 'retry';
    }
    if (!obsolete()) this.publish({ result, remote, connection_revision }, trigger, attempt);
  }
}
