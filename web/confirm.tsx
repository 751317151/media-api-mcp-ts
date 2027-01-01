import { Check, X } from 'lucide-react';
import { type RefObject, useId, useLayoutEffect, useRef } from 'react';
import type { Action } from '../src/core/capabilities.js';
import { tr } from './i18n.js';
import { Estimate, type Quote } from './pricing.js';
import { labels } from './profile.js';
import { ResultMapping } from './studio-controls.js';
import type { Draft } from './studio-shared.js';
import type { useSubmission } from './submission.js';
import type { Kind } from './ui.js';

export type ConfirmRequest = {
  title?: string;
  message: string;
  fact?: { label: string; value: string };
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
};

export function ConfirmFact({ fact, id }: { fact: NonNullable<ConfirmRequest['fact']>; id?: string }) {
  return (
    <div className="confirm-fact" id={id}>
      <span>{fact.label}</span>
      <strong>{fact.value}</strong>
    </div>
  );
}

// 通用确认弹窗：替代原生 window.confirm，统一中英文按钮、焦点与 Escape 关闭行为。
// 打开后默认聚焦“取消”，点击遮罩也可关闭；提示文本通过 aria-describedby 关联。
export function ConfirmDialog({ request, onClose }: { request?: ConfirmRequest; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const messageId = useId();
  const factId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (request && !element.open) {
      element.showModal();
      cancel.current?.focus();
    }
    if (!request && element.open) element.close();
  }, [request]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: 点击遮罩关闭弹窗，键盘用户可使用 Escape 关闭。
    <dialog
      ref={dialog}
      className="confirm-dialog"
      aria-label={request?.title ?? tr('确认操作')}
      aria-describedby={request?.fact ? `${factId} ${messageId}` : request ? messageId : undefined}
      onClose={(event) => {
        // 原生 close 事件可能晚于下一次确认，不能清空已重新打开的弹窗。
        if (!event.currentTarget.open) onClose();
      }}
      onClick={(event) => {
        // 点击遮罩（事件目标为 dialog 本身）时关闭弹窗。
        if (event.target === dialog.current) dialog.current?.close();
      }}
    >
      {request && (
        <>
          <div className="dialog-title">
            <h2>{request.title ?? tr('确认操作')}</h2>
            <button
              className="icon-btn"
              type="button"
              aria-label={tr('关闭')}
              onClick={() => dialog.current?.close()}
            >
              <X size={20} />
            </button>
          </div>
          {request.fact && <ConfirmFact fact={request.fact} id={factId} />}
          <p id={messageId}>{request.message}</p>
          <div className="button-row confirm-actions">
            <button
              ref={cancel}
              type="button"
              className="secondary"
              onClick={() => dialog.current?.close()}
            >
              {tr('取消')}
            </button>
            <button
              type="button"
              className={request.danger ? 'primary danger' : 'primary'}
              onClick={() => {
                const confirm = request.onConfirm;
                dialog.current?.close();
                confirm();
              }}
            >
              {request.confirmLabel ?? tr('确认')}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}

type TestConfirmProps = {
  draft?: Draft;
  capability: Action;
  kind: Kind;
  revision: string;
  tracking: ReturnType<typeof useSubmission>;
  quote?: Quote;
  quoteError: string;
  busy: boolean;
  dialog: RefObject<HTMLDialogElement | null>;
  onClose: () => void;
  onSubmit: () => void;
};

// 接口测试确认弹窗：展示目标接口、请求参数、参考图和费用估价，确认后发送真实请求。
export function TestConfirmDialog({
  draft,
  capability,
  kind,
  revision,
  tracking,
  quote,
  quoteError,
  busy,
  dialog,
  onClose,
  onSubmit,
}: TestConfirmProps) {
  return (
    <dialog
      className="preview-dialog studio-confirm"
      aria-label={tr('确认接口测试')}
      ref={dialog}
      onClose={onClose}
    >
      {draft && (
        <>
          <h2>{tr('确认测试「{}」？', labels[capability])}</h2>
          <p>
            {tr('目标接口')} <strong>{draft.args.profile}</strong>
            {' · '}
            {tr(
              '将发送 {}{}。',
              draft.files.length > 0 ? tr('{} 张原图（含元数据）和', draft.files.length) : '',
              capability === 'speech' ? tr('朗读文本') : tr('提示词'),
            )}
            {kind === 'image' ? tr('生成 {} 张图片。', draft.args.n ?? 1) : ''}
            {tr('服务商可能收费。')}
          </p>
          {tracking.warning && (
            <p className="notice error">
              {tr('上次测试尚未确认完成。请先核对任务和服务商记录，重新确认会发起新请求，可能重复收费。')}
            </p>
          )}
          <code>{draft.endpoint}</code>
          <ResultMapping op={draft.operation} count={draft.files.length} />
          <p>
            {[
              draft.args.model || tr('接口默认模型'),
              draft.args.size,
              draft.args.duration && tr('{} 秒', draft.args.duration),
              draft.args.fps && `${draft.args.fps} fps`,
              draft.args.voice,
              draft.args.speed && tr('语速 {}', draft.args.speed),
              ...Object.entries(draft.args.params).map(([key, value]) => `${key} = ${String(value)}`),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <ol className="confirm-references">
            {draft.files.map((f) => (
              <li key={f.id}>{f.name}</li>
            ))}
          </ol>
          <p className="confirm-prompt">{draft.args.prompt}</p>
          {quoteError ? <p role="alert">{quoteError}</p> : <Estimate quote={quote} />}
          {draft.revision !== revision && <p role="alert">{tr('接口配置已变化，请取消并重新确认。')}</p>}
          <div className="button-row">
            <button type="button" className="secondary" onClick={() => dialog.current?.close()}>
              {tr('取消')}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !quote || !!quote.error_code || draft.revision !== revision}
              onClick={onSubmit}
            >
              <Check size={16} />
              {tr('确认发送测试')}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
