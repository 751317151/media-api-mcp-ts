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

// 每个长期运行的服务共用一个定时器。浏览器只读取进度，不负责执行定时任务。
export class WebDavAutoSync {
  status?: AutoStatus;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private controller = new AbortController();
  private failures = 0;
  private interval = 300_000;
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
    this.failures = this.saveDue = 0;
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

  private schedule(delay: number) {
    clearTimeout(this.timer);
    if (this.controller.signal.aborted) return;
    this.timer = setTimeout(() => void this.check(), Math.max(0, delay));
    this.timer.unref();
  }

  saved() {
    if (!this.status || this.controller.signal.aborted) return;
    this.saveDue = Date.now() + 3000;
    this.status = { result: 'scheduled', connection_revision: this.status.connection_revision };
    this.schedule(3000);
  }

  manual(remote: WebDavStatus) {
    if (!this.status) return;
    this.failures = this.saveDue = 0;
    this.publish({
      result: remote.plan ?? 'retry',
      remote,
      connection_revision: this.status.connection_revision,
    });
  }

  check(): Promise<void> {
    if (this.controller.signal.aborted) return Promise.resolve();
    const remaining = this.saveDue - Date.now();
    if (remaining > 0) {
      this.schedule(remaining);
      return Promise.resolve();
    }
    if (this.running) return this.running;
    clearTimeout(this.timer);
    this.saveDue = 0;
    const signal = this.controller.signal;
    this.running = this.run(signal).finally(() => {
      if (signal.aborted) return;
      this.running = undefined;
      // 传输中又保存过配置，等最后一次修改稳定后重新判断，不能漏掉最新的版本。
      if (this.saveDue) this.schedule(this.saveDue - Date.now());
    });
    return this.running;
  }

  private publish(status: AutoStatus) {
    const checked_at = Date.now();
    const retry = status.result === 'retry';
    const delay = retry ? Math.min(this.interval, 15000 * 2 ** Math.min(this.failures, 6)) : this.interval;
    this.failures = retry ? this.failures + 1 : 0;
    this.status = { ...status, checked_at, retry_at: retry ? checked_at + delay : undefined };
    this.schedule(delay);
  }

  private async run(signal: AbortSignal) {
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
      this.interval = form.interval_minutes * 60_000;
      if (form.source === 'none' || (!form.auto_pull && !form.auto_push)) {
        this.status = undefined;
        // 其他控制台进程也可能改变本机偏好。停用时只检查本地设置，不访问网络或凭据库。
        this.schedule(this.interval);
        return;
      }
      remote = await webdavStatus(this.path, form.revision, signal);
      if (obsolete()) return;
      result = remote.plan ?? 'retry';
      const auto = { signal, etag: remote.etag ?? null };
      if (remote.local_revision && result === 'push' && form.auto_push) {
        remote = await webdavPush(this.path, remote.local_revision, false, form.revision, auto);
        result = remote.error ? 'retry' : 'pushed';
      } else if (remote.local_revision && result === 'pull' && form.auto_pull) {
        remote = await webdavPull(this.path, remote.local_revision, undefined, form.revision, auto);
        result = remote.error ? 'retry' : 'pulled';
      }
    } catch (error) {
      if (error instanceof HistoryConfirmation) result = 'history';
      else if (error instanceof Problem && error.code === 'webdav_credentials') result = 'credentials';
      else if (error instanceof LockBusy) result = 'retry';
      else if (error instanceof Conflict || (error instanceof Problem && error.code === 'webdav_conflict'))
        result = 'conflict';
      else result = 'retry';
    }
    if (!obsolete()) this.publish({ result, remote, connection_revision });
  }
}
