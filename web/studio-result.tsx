import { ArrowUpRight, FlaskConical, LoaderCircle } from 'lucide-react';
import { tr } from './i18n.js';
import { Preview } from './studio-controls.js';
import { filename, type Result } from './studio-shared.js';
import type { Kind } from './ui.js';

type ResultPanelProps = {
  result?: Result;
  busy: boolean;
  kind: Kind;
  output: string;
  resultFolder: string;
  onLibrary: () => void;
  onReuse?: (name: string, bytes: number, revision: string) => void;
};

// 测试结果面板：展示生成文件预览、任务信息、错误提示和保存目录。
export function ResultPanel({
  result,
  busy,
  kind,
  output,
  resultFolder,
  onLibrary,
  onReuse,
}: ResultPanelProps) {
  return (
    <section className="panel studio-output" aria-label={tr('测试结果')} aria-live="polite">
      <h2>{tr('测试结果')}</h2>
      {!result?.media.length && (
        <div className="result-canvas">
          {busy ? <LoaderCircle className="spin" size={30} /> : <FlaskConical size={30} />}
          <p>
            {busy
              ? tr('发送后可在任务与用量中查询，请勿重复提交。')
              : result
                ? result.status === 'pending'
                  ? tr('任务待查询，请使用 media_get_task 查询进度。')
                  : result.status === 'cancelled'
                    ? tr('服务商已确认取消任务。')
                    : tr('没有收到可保存的文件')
                : tr('提交后在这里查看测试结果')}
          </p>
        </div>
      )}
      {result?.task_id && (
        <p>
          {tr('任务 ID')} <code>{result.task_id}</code>
        </p>
      )}
      {result?.media.map((m, index) => (
        <div className="studio-result" key={m.path}>
          {kind === 'image' && (
            <Preview
              source={filename(m.path)}
              alt={tr('生成结果 {}', index + 1)}
              index={index + 1}
              onUse={
                onReuse
                  ? (revision) => {
                      onReuse(filename(m.path), m.bytes, revision);
                    }
                  : undefined
              }
            />
          )}
          <p>
            {tr('已保存')} · {m.width && m.height ? `${m.width} × ${m.height} · ` : ''}{' '}
            {(m.bytes / 1024).toFixed(1)} KB
          </p>
          <code>{m.path}</code>
        </div>
      ))}
      {result && (
        <>
          {result.errors.length > 0 && (
            <p className="notice error" role="alert">
              {result.submitted
                ? tr('已尝试提交，请先核对服务商记录，避免重复扣费。')
                : tr('未提交，请检查输入和接口配置。')}{' '}
              {result.errors.join(' ')}
            </p>
          )}
          {result.warnings.length > 0 && <p className="notice">{result.warnings.join(' ')}</p>}
          {result.receipts.length > 0 && (
            <p>
              {tr('可让 Agent 使用 media_recover 恢复任务。')}
              <code>{result.receipts.join(' ')}</code>
            </p>
          )}
          {result.media.length > 0 && (
            <button className="secondary" type="button" onClick={onLibrary}>
              {tr('查看项目素材')} <ArrowUpRight size={15} />
            </button>
          )}
        </>
      )}
      <p className="studio-hint">
        {tr('保存目录')} <code>{result ? resultFolder : output}</code>
      </p>
    </section>
  );
}
