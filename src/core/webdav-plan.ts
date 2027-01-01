import type { WebDavRemote, WebDavSettings, WebDavSync } from './webdav.js';

export type WebDavPlan =
  | 'locked'
  | 'empty'
  | 'first_upload'
  | 'local_removed'
  | 'choose'
  | 'unverified'
  | 'current'
  | 'pull'
  | 'push'
  | 'conflict';
export type WebDavStatus = Partial<WebDavRemote> & {
  configured: boolean;
  url?: string;
  path?: string;
  synced?: boolean;
  error?: string;
  plan?: WebDavPlan;
  unlock?: { id: string; connection_revision: string; can_remember: boolean };
  review?: 'history' | 'credentials';
  local_revision?: string;
  // 仅手动传输前的预检返回，绑定用户看到的远端版本。
  remote_revision?: string;
  // 加密同步时，包含本机凭据变化的修订号与配置文件修订号分开校验。
  sync_revision?: string;
  synced_at?: number;
  last_action?: 'push' | 'pull';
  // 仅本次操作实际完成的传输。跳过同步时上次的历史方向仍会保留。
  transferred?: 'push' | 'pull';
};
export type AutoStatus = {
  result:
    | WebDavPlan
    | 'checking'
    | 'scheduled'
    | 'pulled'
    | 'pushed'
    | 'retry'
    | 'history'
    | 'credentials'
    | 'failed'
    | 'secret_error';
  checked_at?: number;
  retry_at?: number;
  connection_revision?: string;
  remote?: WebDavStatus;
};

// 只将同一目标的记录作为共同基线，不比较两台机器的时钟。
export function sameTarget(sync: WebDavSync | undefined, settings: WebDavSettings): sync is WebDavSync {
  return (
    !!sync &&
    sync.connection === settings.connection &&
    sync.url === settings.url &&
    sync.path === settings.path
  );
}
export function planWebdav(
  remote: WebDavRemote,
  baseline: WebDavSync | undefined,
  localRevision: string | undefined,
  hasBackup = false,
): WebDavPlan {
  if (!remote.exists) return localRevision ? 'first_upload' : 'empty';
  // 删除最后一个接口会把文件移至 .bak。保留这个选择，只有全新目录才自动初始化。
  if (!localRevision) return hasBackup ? 'local_removed' : 'pull';
  if (!baseline?.revision) return 'choose';
  if (!remote.etag || !baseline.etag || !/^"[^"\s]*"$/.test(baseline.etag)) return 'unverified';
  const localChanged = localRevision !== baseline.revision;
  const remoteChanged = remote.etag !== baseline.etag;
  if (localChanged && remoteChanged) return 'conflict';
  if (localChanged) return 'push';
  return remoteChanged ? 'pull' : 'current';
}
