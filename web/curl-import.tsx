import { ClipboardPaste } from 'lucide-react';
import { useRef, useState } from 'react';
import type { Action } from '../src/core/capabilities.js';
import { type ImportedRequest, parseCurl } from './curl.js';
import { tr } from './i18n.js';
import { actions, labels } from './profile.js';

export function CurlImport({ apply }: { apply: (item: ImportedRequest, reference: boolean) => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [selected, setSelected] = useState<Action | ''>('');
  const [item, setItem] = useState<ImportedRequest>();
  const [reference, setReference] = useState(false);
  const [error, setError] = useState('');
  function clear() {
    if (input.current) input.current.value = '';
    setReference(false);
    setItem(undefined);
    setError('');
  }
  function read(text: string) {
    clear();
    try {
      setItem(parseCurl(text, selected || undefined));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const auth = item?.profile.auth;
  return (
    <details
      className="curl-import"
      onToggle={(e) => {
        if (!e.currentTarget.open) clear();
      }}
    >
      <summary>
        <ClipboardPaste size={15} />
        {tr('导入 cURL')}
      </summary>
      <div className="curl-content">
        {!item ? (
          <>
            <label className="field">
              <span>{tr('导入能力')}</span>
              <select
                aria-label={tr('导入能力')}
                value={selected}
                onChange={(e) => setSelected(e.target.value as Action | '')}
              >
                <option value="">{tr('按路径自动识别')}</option>
                {actions.map((a) => (
                  <option key={a} value={a}>
                    {labels[a]}
                  </option>
                ))}
              </select>
            </label>
            <p>
              {tr(
                '粘贴一条 POST 示例即可预览。仅在浏览器解析，密钥、提示词和文件名不会填入表单。建议先移除真实密钥。',
              )}
            </p>
            <textarea
              ref={input}
              rows={4}
              aria-label={tr('cURL 请求示例')}
              spellCheck={false}
              autoComplete="off"
              placeholder="curl https://api.example.com/v1/images/generations …"
              onPaste={(e) => {
                e.preventDefault();
                read(e.clipboardData.getData('text/plain'));
              }}
            />
            {error && (
              <p className="notice error" role="alert">
                {error}
              </p>
            )}
            <button type="button" className="secondary" onClick={() => read(input.current?.value ?? '')}>
              {tr('解析示例')}
            </button>
          </>
        ) : (
          <>
            <section className="curl-summary" aria-label={tr('导入预览')} aria-live="polite">
              <strong>
                {item.label} · {item.op.transport} ·{' '}
                {auth?.type === 'header'
                  ? auth.header
                  : auth?.type === 'bearer'
                    ? 'Bearer'
                    : tr('无需认证')}
              </strong>
              <code>{item.url}</code>
              <code>
                {tr('模型')} {item.profile.model}
              </code>
              {item.op.image_field && (
                <code>{tr('图片字段 {} · 最多 {} 张', item.op.image_field, item.op.max_input_images)}</code>
              )}
              {item.profile.images && (
                <code>
                  {tr(
                    '尺寸 {} · 响应 {}',
                    item.profile.images.size ?? tr('未指定'),
                    item.profile.images.response_format === 'omit'
                      ? tr('自动识别')
                      : item.profile.images.response_format,
                  )}
                </code>
              )}
            </section>
            {item.action === 'image' && item.op.transport === 'json' && (
              <label className="check-line">
                <input
                  type="checkbox"
                  checked={reference}
                  onChange={(e) => setReference(e.target.checked)}
                />
                {tr('同一路径也支持图生图（multipart）')}
              </label>
            )}
            <p>
              {tr('仅发送示例中的请求字段。请核对地址、模型、数量上限及轮询设置。')}
              {auth?.type !== 'none' ? tr('请另填 API Key。') : ''}
              {tr('保存前不会更改配置。')}
            </p>
            <div className="button-row">
              <button type="button" className="primary" onClick={() => apply(item, reference)}>
                {tr('填入表单')}
              </button>
              <button type="button" className="secondary" onClick={clear}>
                {tr('重新粘贴')}
              </button>
            </div>
          </>
        )}
      </div>
    </details>
  );
}
