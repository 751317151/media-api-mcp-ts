import { Eye, EyeOff, KeyRound, LoaderCircle } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { validSyncPassphrase } from '../src/core/limits.js';
import { ConfirmFact, type ConfirmRequest } from './confirm.js';
import { tr } from './i18n.js';
import type { State, WebDavStatus } from './ui.js';

export type UnlockAction = (input: {
  id: string;
  connection_revision: string;
  revision: string;
  passphrase: string;
  remember: boolean;
}) => Promise<State>;

const deferred = 'media-webdav-deferred';
export function deferredUnlock() {
  try {
    return sessionStorage.getItem(deferred) ?? '';
  } catch {
    return '';
  }
}
export function deferUnlock(key: string) {
  try {
    if (key) sessionStorage.setItem(deferred, key);
    else sessionStorage.removeItem(deferred);
  } catch {
    /* 浏览器禁用存储时只保留当前页面的选择。 */
  }
}

export function UnlockDialog({
  target,
  backup,
  challenge,
  later,
  submit,
}: {
  target: string;
  backup: NonNullable<ConfirmRequest['fact']>;
  challenge: NonNullable<WebDavStatus['unlock']>;
  later: () => void;
  submit: (passphrase: string, remember: boolean) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const [visible, setVisible] = useState(false);
  const [remember, setRemember] = useState(challenge.can_remember);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    field.current?.focus();
    return () => element?.close();
  }, []);
  async function unlock() {
    const input = field.current;
    if (!input || busy) return;
    if (!validSyncPassphrase(input.value)) {
      setError(tr('同步密码至少需要 4 个字符。'));
      input.focus();
      return;
    }
    setError('');
    setBusy(true);
    try {
      await submit(input.value, remember);
      input.value = '';
    } catch (e) {
      setError((e as Error).message);
      setVisible(false);
      input.focus();
      input.select();
    } finally {
      setBusy(false);
    }
  }
  return createPortal(
    <dialog
      className="confirm-dialog unlock-dialog"
      ref={dialog}
      aria-labelledby={id}
      aria-describedby={`${id}-help`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) later();
      }}
    >
      <form
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void unlock();
        }}
      >
        <div className="dialog-title">
          <h2 id={id}>
            <KeyRound size={18} />
            {tr('解锁 WebDAV 配置')}
          </h2>
        </div>
        <div id={`${id}-help`}>
          <p>{tr('远端配置和 API 密钥已加密。请输入上传时设置的同步密码。有本地修改时，会先请你核对。')}</p>
          <ConfirmFact fact={backup} />
        </div>
        <p className="field-help">
          <code>{target}</code>
        </p>
        <div className="field">
          <label htmlFor={`${id}-key`}>{tr('同步密码')}</label>
          <div className="unlock-input">
            <input
              id={`${id}-key`}
              ref={field}
              type={visible ? 'text' : 'password'}
              autoComplete="new-password"
              spellCheck={false}
              autoCapitalize="none"
              maxLength={256}
              placeholder={tr('至少 4 个字符')}
              required
              readOnly={busy}
              onInput={() => setError('')}
              aria-invalid={!!error}
            />
            <button
              type="button"
              className="icon-btn"
              disabled={busy}
              aria-label={visible ? tr('隐藏密码') : tr('显示密码')}
              onClick={() => setVisible(!visible)}
            >
              {visible ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
        </div>
        {challenge.can_remember && (
          <label className="unlock-remember">
            <input
              type="checkbox"
              checked={remember}
              disabled={busy}
              onChange={(e) => setRemember(e.target.checked)}
            />
            {tr('在此设备记住密码')}
          </label>
        )}
        <p className="field-help">
          {remember
            ? tr('同步密码将保存在本机系统凭据库。')
            : tr('仅在当前服务运行期间解锁，重启后需要重新输入密码。')}
        </p>
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        <div className="button-row confirm-actions">
          <button type="button" className="secondary" onClick={later} disabled={busy}>
            {tr('稍后处理')}
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy && <LoaderCircle className="spin" size={16} />}
            {tr('解锁并同步')}
          </button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}
