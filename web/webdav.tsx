import {
  Check,
  CloudDownload,
  CloudUpload,
  KeyRound,
  LoaderCircle,
  Plug,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { validSyncPassphrase } from '../src/core/limits.js';
import type { AutoStatus } from '../src/core/webdav-plan.js';
import { HistoryConfirmation, request } from './api.js';
import { ConfirmDialog, type ConfirmRequest } from './confirm.js';
import { Field } from './fields.js';
import { locale, tr } from './i18n.js';
import { historyChange, savedDays } from './restore.js';
import { type State, time, type WebDavStatus } from './ui.js';
import { watchTabs } from './webdav-status.js';
import { deferredUnlock, deferUnlock, type UnlockAction, UnlockDialog } from './webdav-unlock.js';

type Transfer = 'sync' | 'push' | 'pull';
export type WebDavAction = (
  action: Transfer,
  revision: string,
  connectionRevision: string,
  force?: boolean,
  confirmHistory?: string,
  remoteRevision?: string,
) => Promise<State>;

function backupFact(remote: Pick<WebDavStatus, 'exists' | 'modified'>) {
  const label = tr('远端备份时间');
  if (remote.exists === false) return { label, value: tr('暂无远端备份') };
  const stamp = Date.parse(remote.modified ?? '');
  if (!Number.isFinite(stamp)) return { label, value: tr('服务器未提供有效的修改时间') };
  const value = new Intl.DateTimeFormat(locale() === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
    hourCycle: 'h23',
  }).format(stamp);
  return { label, value };
}

type Address = {
  url: string;
  path: string;
  user: string;
  auto_sync: boolean;
  sync_secrets: boolean;
};
type Connection = Address & {
  source: 'none' | 'local' | 'environment';
  revision: string;
  has_password: boolean;
  has_passphrase: boolean;
  temporary?: boolean;
  legacy_direction?: 'push' | 'pull';
  warning?: string;
};
type Operation = 'test' | 'save' | 'clear';
function syncMessage(result: AutoStatus['result'] | undefined) {
  switch (result) {
    case 'locked':
      return tr('WebDAV 已锁定，上传和拉取已暂停。');
    case 'first_upload':
      return tr('点击“立即同步”即可创建远端文件。');
    case 'local_removed':
      return tr('本机只保留了备份。需要恢复配置时，请手动拉取或还原备份。');
    case 'choose':
      return tr('两端已有配置，但没有共同的同步记录。请先选择拉取或上传。');
    case 'conflict':
      return tr('两端都已修改。自动同步已暂停，请选择保留哪一份配置。');
    case 'unverified':
      return tr('远端版本无法核实。请手动同步并检查服务是否支持强 ETag。');
    case 'history':
      return tr('拉取会清理历史记录，请手动拉取并确认保留天数。');
    case 'credentials':
      return tr('接口地址或密钥绑定已变化，请核对远端配置后手动拉取。');
    case 'secret_error':
      return tr('请核对同步密码和远端文件的加密格式，再手动同步。');
    case 'failed':
      return tr('自动重试已停止，请检查连接后点击“立即同步”。');
    case 'pulled':
      return tr('已自动拉取远端配置。');
    case 'pushed':
      return tr('已自动推送本机配置。');
    case 'scheduled':
      return tr('本机配置已保存，3 秒后检查同步。');
    case 'checking':
      return tr('正在检查同步状态…');
    case 'retry':
      return tr('本次同步未能完成，将在后台重试。');
    case 'pull':
      return tr('远端配置可拉取。');
    case 'push':
      return tr('本机配置可上传。');
    default:
      return '';
  }
}
export function WebDavPanel({
  active,
  data,
  dirty,
  webdav,
  unlock,
  autoChanged,
  saving,
  setSaving,
  syncing,
  setSyncing,
  onDirty,
  onPull,
}: {
  active: boolean;
  data: State;
  dirty: boolean;
  webdav: WebDavAction;
  unlock?: UnlockAction;
  autoChanged: (revision?: string) => void;
  saving: boolean;
  setSaving: (v: boolean) => void;
  syncing: boolean;
  setSyncing: (v: boolean) => void;
  onDirty: (v: boolean) => void;
  onPull: () => void;
}) {
  const [deferred, setDeferred] = useState(deferredUnlock);
  const needsPrompt = !!data.auto_sync?.remote?.unlock;
  const [connection, setConnection] = useState<Connection>();
  const [draft, setDraft] = useState<Address>();
  const password = useRef<HTMLInputElement>(null);
  const passphrase = useRef<HTMLInputElement>(null);
  const repeated = useRef<HTMLInputElement>(null);
  const [hasInput, setHasInput] = useState(false);
  const [operation, setOperation] = useState<Operation>();
  const [confirm, setConfirm] = useState<ConfirmRequest>();
  const [webdavNotice, setWebdavNotice] = useState<{ text: string; error?: boolean }>();
  const [statusInfo, setStatus] = useState<WebDavStatus>();
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState(0);
  const connectionChanges = useRef(0);
  const statusRead = useRef<AbortController | undefined>(undefined);
  const reviewRead = useRef<AbortController | undefined>(undefined);
  const [reviewing, setReviewing] = useState(false);
  const [manualSync, setManualSync] = useState(0);
  const stale = loaded !== refresh;
  const [reloading, setReloading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const finished = useRef<WebDavStatus | undefined>(undefined);
  const busy = saving || syncing || !!operation || reloading || reviewing;
  const value = draft ?? connection;
  const edited = !!draft || hasInput;
  const environment = connection?.source === 'environment';
  const configured = connection && connection.source !== 'none';
  const automatic = configured && connection.auto_sync;
  const sameTarget =
    !!connection &&
    value?.url === connection.url &&
    value.path === connection.path &&
    value.user === connection.user;
  const reusePassphrase = sameTarget && connection?.has_passphrase;
  const auto =
    automatic && connection.revision === data.auto_sync?.connection_revision ? data.auto_sync : undefined;
  const autoRemote = auto?.remote;
  useEffect(() => {
    if (!autoRemote || syncing || stale) return;
    // 连接面板早先发出的远端查询可能晚于后台同步完成。
    statusRead.current?.abort();
    setStatus(autoRemote);
  }, [autoRemote, syncing, stale]);
  useEffect(() => onDirty(edited), [edited, onDirty]);
  useEffect(() => {
    if (!active) setConfirm(undefined);
    return () => reviewRead.current?.abort();
  }, [active]);
  function secretChanged() {
    setHasInput(!!(password.current?.value || passphrase.current?.value || repeated.current?.value));
    setWebdavNotice(undefined);
  }
  function clearPassphrase() {
    if (passphrase.current) passphrase.current.value = '';
    if (repeated.current) repeated.current.value = '';
  }
  function reset() {
    setDraft(undefined);
    if (password.current) password.current.value = '';
    clearPassphrase();
    setHasInput(false);
    setWebdavNotice(undefined);
  }
  useEffect(
    () =>
      watchTabs((change) => {
        // 仅手动同步时没有自动状态可用。同一修订号重新上传也需要刷新同步记录。
        if (change === 'manual') setManualSync((n) => n + 1);
        if (change !== 'connection') return;
        connectionChanges.current++;
        reviewRead.current?.abort();
        setRefresh((n) => n + 1);
        setConfirm(undefined);
        setWebdavNotice(undefined);
        setStatus(undefined);
      }),
    [],
  );
  // 旧连接有修改时保留表单和密码框，直到用户主动放弃。读取中的变更会取消旧请求。
  useEffect(() => {
    if ((!active && !needsPrompt) || (connection && !stale) || edited || operation || syncing) return;
    const abort = new AbortController();
    setLoadError('');
    setReloading(true);
    void request('/api/webdav/settings', { signal: abort.signal })
      .then((r) => r.json())
      .then((settings: Connection) => {
        if (abort.signal.aborted) return;
        setLoaded(refresh);
        setConnection(settings);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setLoadError((e as Error).message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setReloading(false);
      });
    return () => abort.abort();
  }, [active, needsPrompt, connection, refresh, stale, edited, operation, syncing]);
  // 连接和本地配置任一改变都需要重新核对。推拉操作的响应已包含远端状态。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅重新核对已保存的连接，不随输入框变化发送请求。
  useEffect(() => {
    if (!active || !connection || connection.source === 'none' || syncing || stale) return;
    if (finished.current && finished.current === data.webdav) {
      finished.current = undefined;
      return;
    }
    const abort = new AbortController();
    statusRead.current = abort;
    setStatus((previous) => (previous?.unlock ? previous : undefined));
    void request(`/api/webdav?connection_revision=${connection.revision}`, {
      signal: abort.signal,
      timeoutMs: 55000,
    })
      .then((r) => r.json())
      .then((result: WebDavStatus) => {
        if (!abort.signal.aborted) setStatus(result);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setStatus({ configured: false, error: (e as Error).message });
      });
    return () => abort.abort();
  }, [active, connection, syncing, data.revision, data.webdav, stale, manualSync]);
  function refreshConnection() {
    function reload() {
      // 重新读取会卸载弹窗，不能等原生 close 事件清空确认请求。
      setConfirm(undefined);
      reset();
      setConnection(undefined);
      setStatus(undefined);
      setRefresh((n) => n + 1);
    }
    if (edited)
      setConfirm({
        title: tr('刷新 WebDAV 状态'),
        message: tr('放弃当前表单中未保存的修改？'),
        confirmLabel: tr('放弃修改'),
        onConfirm: reload,
      });
    else reload();
  }
  function change<K extends keyof Address>(field: K, next: Address[K]) {
    if (!connection || !value) return;
    const { url, path, user, auto_sync, sync_secrets } = value;
    const changed = { url, path, user, auto_sync, sync_secrets, [field]: next };
    if (field === 'sync_secrets' && !next) {
      clearPassphrase();
      secretChanged();
    }
    const keys = Object.keys(changed) as (keyof Address)[];
    setDraft(keys.some((key) => changed[key] !== connection[key]) ? changed : undefined);
    setWebdavNotice(undefined);
  }
  async function submit(action: Operation, confirmed = false) {
    if (!connection || !value || busy || environment || stale) return;
    const test = action === 'test';
    const clear = action === 'clear';
    // 测试只使用 WebDAV 登录信息。同步密码仅在保存时提交给本机服务。
    const secret = action === 'save' && value.sync_secrets ? passphrase.current?.value : undefined;
    if (action === 'save' && value.sync_secrets) {
      const message =
        (!reusePassphrase || secret) && (!secret || !validSyncPassphrase(secret))
          ? tr('同步密码至少需要 4 个字符。')
          : secret !== repeated.current?.value
            ? tr('两次输入的同步密码不一致。')
            : secret && secret === password.current?.value
              ? tr('同步密码不能与 WebDAV 密码相同。')
              : '';
      if (message) {
        setWebdavNotice({ text: message, error: true });
        return;
      }
    }
    if (
      action === 'save' &&
      !confirmed &&
      connection.has_passphrase &&
      (!value.sync_secrets || secret || !sameTarget)
    ) {
      setConfirm({
        title: tr('替换本机同步设置'),
        message: tr('本机保存的旧同步密码将被移除。请确认已另行保管旧密码，以便读取原有加密文件。'),
        confirmLabel: tr('确认更改'),
        danger: true,
        onConfirm: () => void submit('save', true),
      });
      return;
    }
    const started = connectionChanges.current;
    setOperation(action);
    setWebdavNotice(undefined);
    try {
      const { url, path, user, auto_sync, sync_secrets } = value;
      const { revision } = connection;
      const response = await request(test ? '/api/webdav/test' : '/api/webdav/settings', {
        method: test ? 'POST' : clear ? 'DELETE' : 'PUT',
        timeoutMs: 35000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          clear
            ? { revision }
            : {
                url,
                path,
                user,
                revision,
                ...(test ? {} : { auto_sync, sync_secrets, passphrase: secret || undefined }),
                password: password.current?.value || undefined,
              },
        ),
      });
      if (test) {
        const { exists } = await response.json();
        if (started !== connectionChanges.current) return;
        setWebdavNotice({
          text: exists
            ? tr('连接成功，已找到远端文件。')
            : tr('服务可达，未找到远端文件。请确认路径和写入权限。'),
        });
        return;
      }
      const next: Connection = await response.json();
      if (started !== connectionChanges.current) return;
      reset();
      setConnection(next);
      autoChanged(!clear && next.auto_sync ? next.revision : undefined);
      setStatus(undefined);
      setWebdavNotice(
        next.warning
          ? { text: next.warning, error: true }
          : { text: clear ? tr('已清除本机 WebDAV 连接。') : tr('WebDAV 连接已保存。') },
      );
    } catch (e) {
      if (started === connectionChanges.current)
        setWebdavNotice({ text: (e as Error).message, error: true });
    } finally {
      setOperation(undefined);
    }
  }
  function clearConnection() {
    setConfirm({
      title: tr('清除连接'),
      message: tr('清除本机连接及其登录密码和同步密码？远端文件和本地媒体配置会保留。'),
      confirmLabel: tr('清除连接'),
      danger: true,
      onConfirm: () => void submit('clear'),
    });
  }
  // 上传只读取保存过的文件。包括上传期间的编辑，只有确认拉取才放弃草稿。
  async function runWebdav(
    action: Transfer,
    reviewed?: WebDavStatus,
    force = false,
    confirmHistory?: string,
  ) {
    if (!connection) return;
    const started = connectionChanges.current;
    setSyncing(true);
    if (action !== 'push') setSaving(true);
    setWebdavNotice(undefined);

    try {
      const next = await webdav(
        action,
        data.revision,
        connection.revision,
        force,
        confirmHistory,
        reviewed?.remote_revision,
      );
      if (started !== connectionChanges.current) return;
      if (action === 'pull') onPull();
      setStatus(next.webdav);
      finished.current = next.webdav;
      const result = next.webdav;
      if (result?.error) setWebdavNotice({ text: result.error, error: true });
      else if (result?.transferred === 'push') setWebdavNotice({ text: tr('已上传配置到 WebDAV。') });
      else if (result?.transferred === 'pull') setWebdavNotice({ text: tr('已从 WebDAV 拉取配置。') });
      else if (result?.synced) setWebdavNotice({ text: tr('两端版本一致，本次无需传输。') });
    } catch (e) {
      if (started !== connectionChanges.current) return;
      const failure = e as Error & { code?: string };
      if (action !== 'push' && e instanceof HistoryConfirmation) {
        setConfirm({
          title: tr('从 WebDAV 拉取'),
          fact: backupFact(reviewed ?? { exists: true, modified: e.modified }),
          message:
            historyChange(savedDays(data.config), e.days).message +
            (dirty ? tr('未保存的草稿会被放弃。') : ''),
          confirmLabel: tr('拉取并确认清理'),
          danger: true,
          onConfirm: () => void runWebdav('pull', reviewed, false, e.confirmation),
        });
      } else if (failure.code === 'webdav_locked') {
        setManualSync((n) => n + 1);
      } else if (action === 'push' && failure.code === 'webdav_conflict') {
        setStatus((current) => (current ? { ...current, synced: false } : current));
        setConfirm({
          title: tr('远端配置已变化'),
          fact: reviewed && backupFact(reviewed),
          message:
            tr('远端版本无法核实或已被其他设备修改。强制上传会覆盖远端配置，是否继续？') +
            (connection.sync_secrets
              ? tr('将使用当前同步密码加密配置和 API 密钥。')
              : tr('仅会替换普通配置，已加密的远端文件受保护。')),
          confirmLabel: tr('强制上传'),
          danger: true,
          onConfirm: () => {
            void runWebdav('push', reviewed, true);
          },
        });
      } else {
        setWebdavNotice({ text: failure.message, error: true });
      }
    } finally {
      setSyncing(false);
      if (action !== 'push') setSaving(false);
    }
  }
  async function confirmWebdav(action: 'push' | 'pull') {
    if (!connection || connection.source === 'none' || busy || edited || stale) return;
    // 每次确认前重新检查，避免把上次本机同步的时间误当成当前远端备份时间。
    statusRead.current?.abort();
    const controller = new AbortController();
    reviewRead.current = controller;
    setReviewing(true);
    setWebdavNotice(undefined);
    let remote: WebDavStatus;
    try {
      const response = await request(`/api/webdav?connection_revision=${connection.revision}&review=1`, {
        signal: controller.signal,
        timeoutMs: 55000,
      });
      remote = await response.json();
      if (controller.signal.aborted) return;
      setStatus(remote);
      if (remote.unlock) return;
      if (
        remote.error ||
        !remote.configured ||
        typeof remote.exists !== 'boolean' ||
        !remote.remote_revision
      )
        throw new Error(remote.error || tr('无法核对远端备份，请刷新后重试。'));
      if (action === 'pull' && !remote.exists) throw new Error(tr('远端还没有配置文件。'));
    } catch (error) {
      if (!controller.signal.aborted) setWebdavNotice({ text: (error as Error).message, error: true });
      return;
    } finally {
      if (reviewRead.current === controller) {
        reviewRead.current = undefined;
        setReviewing(false);
      }
    }
    const target = `${connection.url}/${connection.path}`;
    const fact = backupFact(remote);
    if (action === 'push') {
      setConfirm({
        title: tr('上传到 WebDAV'),
        fact,
        message:
          tr('将把当前已保存的本地配置上传到 {}。', target) + (dirty ? tr('未保存的草稿不会上传。') : ''),
        confirmLabel: tr('上传'),
        onConfirm: () => {
          void runWebdav('push', remote);
        },
      });
      return;
    }
    setConfirm({
      title: tr('从 WebDAV 拉取'),
      fact,
      message:
        tr('将从 {} 拉取配置并覆盖本地文件。拉取前会保留当前配置的 .bak 备份。', target) +
        (dirty ? tr('未保存的草稿会被放弃。') : ''),
      confirmLabel: tr('拉取'),
      danger: true,
      onConfirm: () => {
        void runWebdav('pull', remote);
      },
    });
  }

  const refreshButton = (
    <button className="secondary" type="button" disabled={busy} onClick={refreshConnection}>
      <RefreshCw size={15} />
      {tr('刷新 WebDAV 状态')}
    </button>
  );
  if (!connection || !value || (stale && !edited))
    return (
      <div className="panel">
        {loadError ? (
          <>
            <p role="alert" className="notice error">
              {loadError}
            </p>
            {refreshButton}
          </>
        ) : (
          <p className="field-help">{tr('正在读取 WebDAV 状态…')}</p>
        )}
      </div>
    );
  const reusePassword = sameTarget && connection.has_password;
  const remoteStatus = statusInfo ?? autoRemote;
  const challenge = remoteStatus?.unlock;
  const lockKey = challenge ? `${challenge.connection_revision}:${challenge.id}` : '';
  function postpone(key: string) {
    setDeferred(key);
    deferUnlock(key);
  }
  const latestPlan = statusInfo?.plan;
  const result =
    !auto || auto.result === 'current' || (latestPlan && autoRemote && latestPlan !== autoRemote.plan)
      ? latestPlan
      : auto.result;
  const message = syncMessage(challenge ? 'locked' : (statusInfo?.review ?? result));
  const warning =
    result === 'conflict' ||
    result === 'unverified' ||
    result === 'history' ||
    result === 'credentials' ||
    result === 'secret_error' ||
    result === 'failed' ||
    result === 'retry';
  return (
    <section className="webdav-panel" aria-label={tr('WebDAV 同步')}>
      {challenge && unlock && !edited && !stale && !confirm && !operation && deferred !== lockKey && (
        <UnlockDialog
          key={lockKey}
          challenge={challenge}
          backup={backupFact(remoteStatus)}
          target={`${connection.url}/${connection.path}`}
          later={() => postpone(lockKey)}
          submit={async (passphrase, remember) => {
            const started = connectionChanges.current;
            setSaving(true);
            setSyncing(true);
            try {
              const next = (await unlock({
                passphrase,
                remember,
                id: challenge.id,
                connection_revision: challenge.connection_revision,
                revision: data.revision,
              })) as State & { webdav_form: Connection };
              if (started !== connectionChanges.current) return;
              postpone('');
              setStatus(next.webdav);
              finished.current = next.webdav;
              setConnection(next.webdav_form);
              setWebdavNotice(
                next.webdav_form.warning
                  ? { text: next.webdav_form.warning, error: true }
                  : { text: next.webdav?.synced ? tr('同步完成。') : tr('已解锁，请核对同步状态。') },
              );
            } finally {
              setSaving(false);
              setSyncing(false);
            }
          }}
        />
      )}
      {active && <ConfirmDialog request={confirm} onClose={() => setConfirm(undefined)} />}
      <form
        className="panel settings-form"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void submit('save');
        }}
      >
        {stale && edited && (
          <p role="alert" className="notice error">
            {tr('WebDAV 连接已在其他页面更改，草稿已保留。请记录修改后刷新 WebDAV 状态。')}
          </p>
        )}
        <fieldset disabled={busy || environment || stale} className="form-content">
          <div className="provider-head">
            <h2>
              <Plug size={18} />
              {tr('WebDAV 连接')}
            </h2>
            <span className={configured ? 'badge good' : 'badge muted'}>
              {environment ? tr('环境变量 · 只读') : configured ? tr('已保存到本机') : tr('未配置')}
            </span>
          </div>
          {environment && (
            <p className="field-help">
              {tr('此连接由环境变量管理。移除 MEDIA_API_WEBDAV_URL 并重启控制台后可以编辑本机连接。')}
            </p>
          )}
          <div className="form-grid">
            <Field
              wide
              label={tr('WebDAV 地址')}
              value={value.url}
              set={(v) => change('url', v)}
              type="url"
              maxLength={2048}
              required
              placeholder="https://dav.example.com/remote.php/dav/files/demo"
            />
            <Field
              wide
              label={tr('远端文件路径')}
              value={value.path}
              set={(v) => change('path', v)}
              maxLength={512}
              placeholder="media-api-mcp-ts-config.json"
            />
            {!environment && (
              <>
                <p className="field-help wide">
                  {tr('远程地址需使用 HTTPS。路径相对于上方地址，包含文件名，留空使用默认文件名。')}
                </p>
                <Field
                  label={tr('WebDAV 用户名')}
                  value={value.user}
                  set={(v) => change('user', v)}
                  maxLength={256}
                  placeholder={tr('匿名访问可留空')}
                />
                <label className="field">
                  <span>{tr('WebDAV 密码')}</span>
                  <input
                    type="password"
                    ref={password}
                    maxLength={4096}
                    autoComplete="new-password"
                    placeholder={reusePassword ? tr('留空沿用已保存的密码') : tr('匿名访问可留空')}
                    onInput={secretChanged}
                  />
                </label>
                <p className="field-help wide">
                  <KeyRound size={14} />{' '}
                  {tr('密码只存入本机系统凭据库。使用账号时，更改地址、文件路径或用户名后需重新输入密码。')}
                </p>
              </>
            )}
          </div>
          <section className="sync-preferences" aria-label={tr('同步选项')}>
            <h3>{tr('同步选项')}</h3>
            <div className="sync-options">
              <label>
                <input
                  type="checkbox"
                  checked={value.auto_sync}
                  onChange={(e) => change('auto_sync', e.target.checked)}
                />
                <RefreshCw size={16} />
                {tr('自动同步')}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={value.sync_secrets}
                  onChange={(e) => change('sync_secrets', e.target.checked)}
                />
                <KeyRound size={16} />
                {tr('加密同步 API 密钥')}
              </label>
            </div>
            <p className="field-help">
              {value.auto_sync
                ? tr(
                    '服务启动或保存连接时检查远端更新，最后一次保存配置 3 秒后合并推送。两端同时修改时保留两份配置。',
                  )
                : tr('自动同步已关闭，仅手动上传或拉取。')}
            </p>
            {connection.legacy_direction && value.auto_sync && (
              <p className="field-help">
                {connection.legacy_direction === 'pull' ? tr('当前仅自动拉取。') : tr('当前仅自动推送。')}
                {!environment && tr('保留勾选并保存后将启用双向同步。')}
              </p>
            )}
            {value.auto_sync && !data.config && !data.backup && !environment && (
              <p className="field-help">{tr('本机没有配置时，保存连接后将自动拉取已有的远端配置。')}</p>
            )}
            {connection.temporary && (
              <p className="field-help">{tr('仅在当前服务运行期间解锁，重启后需要重新输入密码。')}</p>
            )}
            {value.sync_secrets && (
              <>
                <p className="field-help">
                  {tr(
                    '整个远端文件都会加密。只同步系统凭据库中的接口密钥，不上传环境变量值、WebDAV 密码或同步密码。',
                  )}
                </p>
                {!environment && (
                  <div className="form-grid">
                    <label className="field">
                      <span>{tr('同步密码')}</span>
                      <input
                        type="password"
                        ref={passphrase}
                        autoComplete="new-password"
                        maxLength={256}
                        placeholder={reusePassphrase ? tr('留空沿用已保存的密码') : tr('至少 4 个字符')}
                        onInput={secretChanged}
                      />
                    </label>
                    <label className="field">
                      <span>{tr('确认同步密码')}</span>
                      <input
                        type="password"
                        ref={repeated}
                        autoComplete="new-password"
                        maxLength={256}
                        placeholder={reusePassphrase ? tr('更改密码时再次输入') : tr('再次输入同步密码')}
                        onInput={secretChanged}
                      />
                    </label>
                    <p className="field-help wide">
                      {tr(
                        '建议使用较长的随机密码并单独保管。新设备需输入相同密码，遗失后无法解密远端文件。',
                      )}
                      {tr('更换同步密码时，请使用新的远端文件路径。')}
                    </p>
                  </div>
                )}
              </>
            )}
            {connection.sync_secrets && !value.sync_secrets && (
              <p className="field-help" role="status">
                {tr('关闭后将移除本机保存的同步密码。远端加密文件仍受保护，请另选路径保存普通配置。')}
              </p>
            )}
          </section>
          {!environment && (
            <div className="button-row settings-actions">
              <button
                type="submit"
                className="primary"
                disabled={(!edited && !connection.legacy_direction) || !value.url.trim()}
              >
                <Check size={16} />
                {tr('保存 WebDAV 设置')}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!value.url.trim()}
                onClick={() => void submit('test')}
              >
                {operation === 'test' ? <LoaderCircle className="spin" size={16} /> : <Plug size={16} />}
                {tr('测试连接')}
              </button>
              {edited && (
                <button type="button" className="secondary" onClick={reset}>
                  {tr('还原连接')}
                </button>
              )}
              {configured && (
                <button type="button" className="remove-profile" onClick={clearConnection}>
                  <Trash2 size={15} />
                  {tr('清除连接')}
                </button>
              )}
            </div>
          )}
        </fieldset>
        {webdavNotice && (
          <p
            className={webdavNotice.error ? 'notice error' : 'notice'}
            role={webdavNotice.error ? 'alert' : 'status'}
          >
            {webdavNotice.text}
          </p>
        )}
      </form>
      <aside className="panel webdav-info">
        <p className="eyebrow">WEBDAV SYNC</p>
        <h2>{tr('同步状态')}</h2>
        <p className="field-help">
          {connection.sync_secrets
            ? tr('配置和接口密钥会一起加密。连接信息和素材文件留在本机。')
            : tr('只同步已保存的媒体配置。连接信息、系统凭据和素材文件留在本机。')}
        </p>
        {configured ? (
          <>
            <p className="config-path">
              <code>
                {connection.url}/{connection.path}
              </code>
            </p>
            {stale ? null : syncing || !statusInfo ? (
              <p className="field-help" role="status">
                {syncing ? tr('正在同步配置…') : tr('正在读取 WebDAV 状态…')}
              </p>
            ) : statusInfo.error ? (
              statusInfo.error !== webdavNotice?.text && (
                <p role="alert" className="notice error">
                  {statusInfo.error}
                </p>
              )
            ) : (
              <p className="field-help">
                {statusInfo.exists
                  ? statusInfo.synced
                    ? tr('已与远端同步。')
                    : tr('远端已有配置，尚未与本机同步。')
                  : tr('远端还没有配置文件。')}
                {typeof statusInfo.bytes === 'number' && ` · ${statusInfo.bytes} B`}
              </p>
            )}
            {message && !syncing && !stale && (
              <p className={warning ? 'notice error' : 'field-help'} role={warning ? 'alert' : 'status'}>
                {message}
              </p>
            )}
            <dl className="sync-history">
              <div>
                <dt>{tr('远端备份时间')}</dt>
                <dd>
                  {reviewing
                    ? tr('正在核对远端备份…')
                    : statusInfo && !statusInfo.error && statusInfo.exists !== undefined
                      ? backupFact(statusInfo).value
                      : '—'}
                </dd>
              </div>
              <div>
                <dt>{tr('上次同步')}</dt>
                <dd>{statusInfo?.synced_at ? time.format(statusInfo.synced_at) : tr('暂无记录')}</dd>
              </div>
              {statusInfo?.last_action && (
                <div>
                  <dt>{tr('同步结果')}</dt>
                  <dd>{statusInfo.last_action === 'pull' ? tr('拉取成功') : tr('上传成功')}</dd>
                </div>
              )}
              {auto?.checked_at && (
                <div>
                  <dt>{tr('上次检查')}</dt>
                  <dd>{time.format(auto.checked_at)}</dd>
                </div>
              )}
              {auto?.retry_at && (
                <div>
                  <dt>{tr('下次重试')}</dt>
                  <dd>{time.format(auto.retry_at)}</dd>
                </div>
              )}
            </dl>
            {edited && <p className="field-help">{tr('请先保存或还原连接，再执行同步。')}</p>}
            <p className="field-help">
              {tr(
                '立即同步每次只选一个方向。仅本机有变化时上传，仅远端有变化时拉取。版本一致则跳过，两端都改过时由你选择。',
              )}
            </p>
            <div className="sync-actions">
              {challenge && (
                <button
                  type="button"
                  className="primary"
                  disabled={busy || stale || edited}
                  onClick={() => postpone('')}
                >
                  <KeyRound size={16} />
                  {tr('解锁 WebDAV 配置')}
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={
                  busy || stale || edited || !!challenge || (!data.config && statusInfo?.exists === false)
                }
                onClick={() => void runWebdav('sync')}
              >
                <RefreshCw size={16} />
                {tr('立即同步')}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy || stale || edited || !!challenge || !data.config}
                onClick={() => void confirmWebdav('push')}
              >
                <CloudUpload size={16} />
                {tr('上传到 WebDAV')}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy || stale || edited || !!challenge || statusInfo?.exists === false}
                onClick={() => void confirmWebdav('pull')}
              >
                <CloudDownload size={16} />
                {tr('从 WebDAV 拉取')}
              </button>
            </div>
          </>
        ) : (
          <p className="field-help">{tr('保存连接后即可上传或拉取配置。测试连接不会写入文件。')}</p>
        )}
        {refreshButton}
      </aside>
    </section>
  );
}
