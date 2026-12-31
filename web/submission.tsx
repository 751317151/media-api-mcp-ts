import { useEffect, useState } from 'react';
import { localRetryDelays, request } from './api.js';
import { tr } from './i18n.js';
import type { State } from './ui.js';

// 用 getter 让语言切换后立即生效，避免模块加载时就把文案固定为某一种语言。
const labels: Record<string, string> = {
  get preparing() {
    return tr('准备中');
  },
  get waiting() {
    return tr('等待服务商');
  },
  get downloading() {
    return tr('下载中');
  },
  get saving() {
    return tr('保存中');
  },
  get completed() {
    return tr('已保存');
  },
  get recoverable() {
    return tr('可恢复');
  },
  get uncertain() {
    return tr('结果待核对');
  },
  get unknown() {
    return tr('无法确认是否提交');
  },
  get not_submitted() {
    return tr('未提交');
  },
  get cancelled() {
    return tr('已取消');
  },
  get failed() {
    return tr('服务商任务失败');
  },
};
type Status = {
  phase: string;
  id?: string;
  elapsed_ms?: number;
  next_action?: string;
  assets?: { asset_id: string; relative_path: string }[];
  receipts?: State['tasks'];
};
const seconds = (ms: number) => tr('{} 秒', Math.floor(ms / 1000));

export function watchSubmission(
  id: string,
  pending: boolean,
  setStatus: (status: Status) => void,
  setError: (failed: boolean) => void,
) {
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
      // 后台 worker 可能在当前页、筛选结果之外取走回执。只复查本地状态，不重发生成请求。
      else if (next.next_action === 'check_receipts') timer = window.setTimeout(check, 5000);
      else dispose();
    } catch {
      if (signal.aborted) return;
      setError(true);
      retry();
    }
  }
  function dispose() {
    stop();
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('online', resume);
  }
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  resume();
  return dispose;
}

export function useSubmission(
  data: Pick<State, 'request_scope' | 'revision' | 'active_requests'> | undefined,
  visible: boolean,
) {
  const key = data?.request_scope ? `media-test-${data.request_scope}` : '';
  const [latest, setLatest] = useState<{ key: string; id: string; pending: boolean }>();
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  useEffect(() => {
    setStatus(undefined);
    setError(false);
    let id = '';
    try {
      if (key) id = sessionStorage.getItem(key) ?? '';
    } catch {
      // 禁用会话存储时仍允许查看任务，但无法跟踪的测试不能提交。
    }
    setLatest({ key, id, pending: false });
  }, [key]);
  const id = latest?.key === key ? latest.id : '';
  const pending = latest?.pending;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh on demand or a config change, not each workspace poll.
  useEffect(() => {
    if (!visible || !id) return;
    return watchSubmission(id, !!pending, setStatus, setError);
  }, [id, pending, visible, revision, data?.revision]);
  function start(id: string) {
    if (!key) return false;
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
      try {
        sessionStorage.removeItem(key);
      } catch {
        // 请求被拒绝后，存储异常不应妨碍清理当前页面状态。
      }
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
          <h2>{tr('项目中的活动请求')}</h2>
          {others.map((row) => (
            <p key={row.id}>
              <code>{row.id.slice(0, 8)}</code> · {labels[row.phase]} · {seconds(row.elapsed_ms)}
            </p>
          ))}
        </section>
      )}
      {(id || s) && (
        <section aria-label={tr('最近一次测试')} className="panel submission">
          <div className="section-head">
            <h2>{tr('最近一次测试')}</h2>
            {id && (
              <button type="button" className="secondary" onClick={refresh}>
                {tr('查询本地状态')}
              </button>
            )}
          </div>
          {id && (
            <small>
              {tr('请求 ID')} <code>{id}</code>
            </small>
          )}
          {error ? (
            <p>{tr('无法查询本地记录，请检查控制台连接并核对服务商记录，避免重复提交。')}</p>
          ) : (
            s && (
              <>
                <p>
                  <strong>{labels[s.phase]}</strong>
                  {s.elapsed_ms != null && ` · ${seconds(s.elapsed_ms)}`}
                  {s.next_action === 'wait' && tr(' · 请勿重复提交')}
                </p>
                {s.phase === 'recoverable' && <p>{tr('请使用以下回执取回结果，无需重新生成。')}</p>}
                {s.next_action === 'check_provider_history' && (
                  <p>{tr('请核对服务商账单和项目素材，未查到结果也可能已收费。')}</p>
                )}
                {s.next_action === 'check_files' && (
                  <p>{tr('部分文件无法从历史记录确认，请查看项目素材。')}</p>
                )}
                {s.assets?.map((a) => (
                  <p key={a.asset_id}>
                    {a.relative_path}
                    <br />
                    <code>{a.asset_id}</code>
                  </p>
                ))}
                {s.receipts?.map((r) => (
                  <p key={r.task_id}>
                    {r.content_pending && r.status === 'pending' && `${tr('已生成，待取件')} · `}
                    {r.status === 'in_use' ? tr('处理中') : r.resume_with} · <code>{r.task_id}</code>
                    {r.next_poll_at && tr(' · 最早查询 {}', new Date(r.next_poll_at).toLocaleString())}{' '}
                    {tr('· 到期 {}', new Date(r.expires).toLocaleString())}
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
