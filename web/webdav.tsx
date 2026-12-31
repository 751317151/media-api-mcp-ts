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
import { HistoryConfirmation, request } from './api.js';
import { ConfirmDialog, type ConfirmRequest } from './confirm.js';
import { Field } from './fields.js';
import { tr } from './i18n.js';
import { historyChange, savedDays } from './restore.js';
import type { State, WebDavStatus } from './ui.js';

export type WebDavAction = (
  action: 'push' | 'pull',
  revision: string,
  connectionRevision: string,
  force?: boolean,
  confirmHistory?: string,
) => Promise<State>;

type Address = { url: string; path: string; user: string };
type Connection = Address & {
  source: 'none' | 'local' | 'environment';
  revision: string;
  has_password: boolean;
  warning?: string;
};
type Operation = 'test' | 'save' | 'clear';
export function WebDavPanel({
  active,
  data,
  dirty,
  webdav,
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
  saving: boolean;
  setSaving: (v: boolean) => void;
  syncing: boolean;
  setSyncing: (v: boolean) => void;
  onDirty: (v: boolean) => void;
  onPull: () => void;
}) {
  const [connection, setConnection] = useState<Connection>();
  const [draft, setDraft] = useState<Address>();
  const password = useRef<HTMLInputElement>(null);
  const [hasInput, setHasInput] = useState(false);
  const [operation, setOperation] = useState<Operation>();
  const [confirm, setConfirm] = useState<ConfirmRequest>();
  const [webdavNotice, setWebdavNotice] = useState<{ text: string; error?: boolean }>();
  const [statusInfo, setStatus] = useState<WebDavStatus>();
  const [refresh, setRefresh] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const finished = useRef<WebDavStatus | undefined>(undefined);
  const busy = saving || syncing || !!operation || reloading;
  const value = draft ?? connection;
  const edited = !!draft || hasInput;
  const environment = connection?.source === 'environment';
  const configured = connection && connection.source !== 'none';
  useEffect(() => onDirty(edited), [edited, onDirty]);
  function reset() {
    setDraft(undefined);
    if (password.current) password.current.value = '';
    setHasInput(false);
    setWebdavNotice(undefined);
  }
  // 只在访问 WebDAV 页面时读取连接。主动刷新发生在放弃草稿之后。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 手动刷新重新读取本机连接，避免后台响应改写输入框。
  useEffect(() => {
    if (!active || connection) return;
    const abort = new AbortController();
    setLoadError('');
    setReloading(true);
    void request('/api/webdav/settings', { signal: abort.signal })
      .then((r) => r.json())
      .then((settings: Connection) => {
        if (!abort.signal.aborted) setConnection(settings);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setLoadError((e as Error).message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setReloading(false);
      });
    return () => abort.abort();
  }, [active, connection, refresh]);
  // 连接和本地配置任一改变都需要重新核对。推拉操作的响应已包含远端状态。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅重新核对已保存的连接，不随输入框变化发送请求。
  useEffect(() => {
    if (!active || !connection || connection.source === 'none' || syncing) return;
    if (finished.current && finished.current === data.webdav) {
      finished.current = undefined;
      return;
    }
    const abort = new AbortController();
    setStatus(undefined);
    void request(`/api/webdav?connection_revision=${connection.revision}`, {
      signal: abort.signal,
      timeoutMs: 35000,
    })
      .then((r) => r.json())
      .then((result: WebDavStatus) => {
        if (!abort.signal.aborted) setStatus(result);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setStatus({ configured: false, error: (e as Error).message });
      });
    return () => abort.abort();
  }, [active, connection, syncing, data.revision, data.webdav]);
  function refreshConnection() {
    function reload() {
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
  function change(field: keyof Address, next: string) {
    if (!connection || !value) return;
    const changed = { url: value.url, path: value.path, user: value.user, [field]: next };
    setDraft(
      changed.url === connection.url && changed.path === connection.path && changed.user === connection.user
        ? undefined
        : changed,
    );
    setWebdavNotice(undefined);
  }
  async function submit(action: Operation) {
    if (!connection || !value || busy || environment) return;
    const test = action === 'test';
    const clear = action === 'clear';
    setOperation(action);
    setWebdavNotice(undefined);
    try {
      const { url, path, user } = value;
      const { revision } = connection;
      const response = await request(test ? '/api/webdav/test' : '/api/webdav/settings', {
        method: test ? 'POST' : clear ? 'DELETE' : 'PUT',
        timeoutMs: 35000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          clear
            ? { revision }
            : { url, path, user, revision, password: password.current?.value || undefined },
        ),
      });
      if (test) {
        const { exists } = await response.json();
        setWebdavNotice({
          text: exists
            ? tr('连接成功，已找到远端文件。')
            : tr('服务可达，未找到远端文件。请确认路径和写入权限。'),
        });
        return;
      }
      const next: Connection = await response.json();
      reset();
      setConnection(next);
      setStatus(undefined);
      setWebdavNotice(
        next.warning
          ? { text: next.warning, error: true }
          : { text: clear ? tr('已清除本机 WebDAV 连接。') : tr('WebDAV 连接已保存。') },
      );
    } catch (e) {
      setWebdavNotice({ text: (e as Error).message, error: true });
    } finally {
      setOperation(undefined);
    }
  }
  function clearConnection() {
    setConfirm({
      title: tr('清除连接'),
      message: tr('清除本机连接及已保存的 WebDAV 密码？远端文件和本地媒体配置会保留。'),
      confirmLabel: tr('清除连接'),
      danger: true,
      onConfirm: () => void submit('clear'),
    });
  }
  // 上传只读取保存过的文件。包括上传期间的编辑，只有确认拉取才放弃草稿。
  async function runWebdav(action: 'push' | 'pull', force = false, confirmHistory?: string) {
    if (!connection) return;
    setSyncing(true);
    if (action === 'pull') setSaving(true);
    setWebdavNotice(undefined);

    try {
      const next = await webdav(action, data.revision, connection.revision, force, confirmHistory);
      if (action === 'pull') onPull();
      setStatus(next.webdav);
      finished.current = next.webdav;
      setWebdavNotice({
        text: action === 'push' ? tr('已上传配置到 WebDAV。') : tr('已从 WebDAV 拉取配置。'),
      });
    } catch (e) {
      const failure = e as Error & { code?: string };
      if (action === 'pull' && e instanceof HistoryConfirmation) {
        setConfirm({
          title: tr('从 WebDAV 拉取'),
          message:
            historyChange(savedDays(data.config), e.days).message +
            (dirty ? tr('未保存的草稿会被放弃。') : ''),
          confirmLabel: tr('拉取并确认清理'),
          danger: true,
          onConfirm: () => void runWebdav('pull', false, e.confirmation),
        });
      } else if (action === 'push' && failure.code === 'webdav_conflict') {
        setStatus((current) => (current ? { ...current, synced: false } : current));
        setConfirm({
          title: tr('远端配置已变化'),
          message: tr('远端版本无法核实或已被其他设备修改。强制上传会覆盖远端配置，是否继续？'),
          confirmLabel: tr('强制上传'),
          danger: true,
          onConfirm: () => {
            void runWebdav('push', true);
          },
        });
      } else {
        setWebdavNotice({ text: failure.message, error: true });
      }
    } finally {
      setSyncing(false);
      if (action === 'pull') setSaving(false);
    }
  }
  function confirmWebdav(action: 'push' | 'pull') {
    if (!connection || connection.source === 'none' || edited) return;
    const target = `${connection.url}/${connection.path}`;
    if (action === 'push') {
      setConfirm({
        title: tr('上传到 WebDAV'),
        message:
          tr('将把当前已保存的本地配置上传到 {}。', target) + (dirty ? tr('未保存的草稿不会上传。') : ''),
        confirmLabel: tr('上传'),
        onConfirm: () => {
          void runWebdav('push');
        },
      });
      return;
    }
    setConfirm({
      title: tr('从 WebDAV 拉取'),
      message:
        tr('将从 {} 拉取配置并覆盖本地文件。拉取前会保留当前配置的 .bak 备份。', target) +
        (dirty ? tr('未保存的草稿会被放弃。') : ''),
      confirmLabel: tr('拉取'),
      danger: true,
      onConfirm: () => {
        void runWebdav('pull');
      },
    });
  }

  const refreshButton = (
    <button className="secondary" type="button" disabled={busy} onClick={refreshConnection}>
      <RefreshCw size={15} />
      {tr('刷新 WebDAV 状态')}
    </button>
  );
  if (!connection || !value)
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
  return (
    <section className="webdav-panel" aria-label={tr('WebDAV 同步')}>
      {active && <ConfirmDialog request={confirm} onClose={() => setConfirm(undefined)} />}
      <form
        className="panel settings-form"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void submit('save');
        }}
      >
        <fieldset disabled={busy || environment} className="form-content">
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
                    placeholder={
                      connection.has_password && !draft ? tr('留空沿用已保存的密码') : tr('匿名访问可留空')
                    }
                    onInput={(e) => {
                      setHasInput(!!e.currentTarget.value);
                      setWebdavNotice(undefined);
                    }}
                  />
                </label>
                <p className="field-help wide">
                  <KeyRound size={14} />{' '}
                  {tr('密码只存入本机系统凭据库。使用账号时，更改地址、文件路径或用户名后需重新输入密码。')}
                </p>
              </>
            )}
          </div>
          {!environment && (
            <div className="button-row settings-actions">
              <button type="submit" className="primary" disabled={!edited || !value.url.trim()}>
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
        <p className="field-help">{tr('只同步已保存的媒体配置。连接信息、系统凭据和素材文件留在本机。')}</p>
        {configured ? (
          <>
            <p className="config-path">
              <code>
                {connection.url}/{connection.path}
              </code>
            </p>
            {syncing || !statusInfo ? (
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
            {edited && <p className="field-help">{tr('请先保存或还原连接，再执行同步。')}</p>}
            <div className="sync-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy || edited || !data.config}
                onClick={() => confirmWebdav('push')}
              >
                <CloudUpload size={16} />
                {tr('上传到 WebDAV')}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy || edited || statusInfo?.exists === false}
                onClick={() => confirmWebdav('pull')}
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
