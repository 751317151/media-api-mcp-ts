import { useEffect, useState } from 'react';
import { localRetryDelays, request } from './api.js';
import type { State } from './main.js';

const labels: Record<string, string> = {
  preparing: '准备中',
  waiting: '等待服务商',
  downloading: '下载中',
  saving: '保存中',
  completed: '已保存',
  recoverable: '可恢复',
  uncertain: '结果待核对',
  unknown: '无法确认是否提交',
  not_submitted: '未提交',
  cancelled: '已取消',
  failed: '服务商任务失败',
};
type Status = {
  phase: string;
  id?: string;
  elapsed_ms?: number;
  next_action?: string;
  assets?: { asset_id: string; relative_path: string }[];
  receipts?: State['tasks'];
};
const seconds = (ms: number) => `${Math.floor(ms / 1000)} 秒`;

export function useSubmission(data: State | undefined, visible: boolean) {
  const key = data?.request_scope ? `media-test-${data.request_scope}` : '';
  const [latest, setLatest] = useState<{ key: string; id: string; pending: boolean }>();
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  useEffect(() => {
    if (!key) return;
    setStatus(undefined);
    setLatest({ key, id: sessionStorage.getItem(key) ?? '', pending: false });
  }, [key]);
  const id = latest?.key === key ? latest.id : '';
  const pending = latest?.pending;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh on demand or a config change, not each workspace poll.
  useEffect(() => {
    if (!visible || !id) return;
    let timer: number | undefined;
    let controller: AbortController | undefined;
    let misses = 0;
    function stop() {
      window.clearTimeout(timer);
      controller?.abort();
    }
    // A reload can race the initial reservation. Never replay the generation POST.
    function retry() {
      const delay = localRetryDelays[misses];
      if (delay === undefined) return;
      timer = window.setTimeout(check, delay);
      misses++;
    }
    function resume() {
      misses = 0;
      void check();
    }
    async function check() {
      stop();
      if (document.hidden) return;
      controller = new AbortController();
      const { signal } = controller;
      try {
        const response = await request('/api/submission', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_id: id }),
          signal,
        });
        const next: Status = await response.json();
        if (signal.aborted) return;
        setError(false);
        const preparing = pending && next.phase === 'unknown';
        setStatus(preparing ? { phase: 'preparing' } : next);
        if (next.phase === 'unknown' && !preparing) return retry();
        misses = 0;
        if (preparing || next.next_action === 'wait') timer = window.setTimeout(check, 1000);
      } catch {
        if (signal.aborted) return;
        setError(true);
        retry();
      }
    }
    resume();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [id, pending, visible, revision, data?.revision]);
  function start(id: string) {
    try {
      sessionStorage.setItem(key, id);
    } catch {
      return false;
    }
    setLatest({ key, id, pending: true });
    setError(false);
    setStatus({ phase: 'preparing' });
    return true;
  }
  function finish(id: string, rejected = false) {
    if (rejected) {
      sessionStorage.removeItem(key);
      setStatus({ phase: 'not_submitted' });
    }
    setLatest({ key, id: rejected ? '' : id, pending: false });
  }
  return {
    start,
    finish,
    refresh,
    status,
    error,
    id,
    warning: !!id && (error || !status || !['completed', 'not_submitted'].includes(status.phase)),
    active: data?.active_requests ?? [],
  };
}

export function SubmissionPanel({
  tracking,
  activity,
}: {
  tracking: ReturnType<typeof useSubmission>;
  activity: boolean;
}) {
  const { status: s, active, id, error, refresh } = tracking;
  const others = active.filter((row) => row.id !== s?.id);
  return (
    <>
      {activity && others.length > 0 && (
        <section className="panel submission">
          <h2>项目中的活动请求</h2>
          {others.map((row) => (
            <p key={row.id}>
              <code>{row.id.slice(0, 8)}</code> · {labels[row.phase]} · {seconds(row.elapsed_ms)}
            </p>
          ))}
        </section>
      )}
      {(id || s) && (
        <section aria-label="最近一次测试" className="panel submission">
          <div className="section-head">
            <h2>最近一次测试</h2>
            {id && (
              <button type="button" className="secondary" onClick={refresh}>
                查询本地状态
              </button>
            )}
          </div>
          {id && (
            <small>
              请求 ID　<code>{id}</code>
            </small>
          )}
          {error ? (
            <p>无法查询本地记录，请检查控制台连接并核对服务商记录，避免重复提交。</p>
          ) : (
            s && (
              <>
                <p>
                  <strong>{labels[s.phase]}</strong>
                  {s.elapsed_ms != null && ` · ${seconds(s.elapsed_ms)}`}
                  {s.next_action === 'wait' && ' · 请勿重复提交'}
                </p>
                {s.phase === 'recoverable' && <p>请使用以下回执取回结果，无需重新生成。</p>}
                {s.next_action === 'check_provider_history' && (
                  <p>请核对服务商账单和项目素材，未查到结果也可能已收费。</p>
                )}
                {s.next_action === 'check_files' && <p>部分文件无法从历史记录确认，请查看项目素材。</p>}
                {s.assets?.map((a) => (
                  <p key={a.asset_id}>
                    {a.relative_path}
                    <br />
                    <code>{a.asset_id}</code>
                  </p>
                ))}
                {s.receipts?.map((r) => (
                  <p key={r.task_id}>
                    {r.content_pending && r.status === 'pending' && '已生成，待取件 · '}
                    {r.status === 'in_use' ? '处理中' : r.resume_with} · <code>{r.task_id}</code>
                    {r.next_poll_at && ` · 最早查询 ${new Date(r.next_poll_at).toLocaleString()}`} · 到期{' '}
                    {new Date(r.expires).toLocaleString()}
                  </p>
                ))}
              </>
            )
          )}
        </section>
      )}
    </>
  );
}
