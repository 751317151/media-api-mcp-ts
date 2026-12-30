import { useEffect, useState } from 'react';
import { ACTIVITY_PAGE_SIZE } from '../src/core/limits.js';
import { request } from './api.js';
import { tr } from './i18n.js';
import { price, source, usd } from './pricing.js';
import { type ActivityQuery, Empty, Heading, labels, type State, time } from './ui.js';

// 用 getter 让语言切换后立即生效，避免模块加载时就把文案固定为某一种语言。
const statuses: Record<string, string> = {
  get pending() {
    return tr('待查询');
  },
  get failed() {
    return tr('失败');
  },
  get completed() {
    return tr('已完成');
  },
  get cancelled() {
    return tr('已取消');
  },
  get partial() {
    return tr('部分完成');
  },
};
const taskLabels = {
  get pending() {
    return tr('待查询');
  },
  get in_use() {
    return tr('处理中');
  },
  get download() {
    return tr('待下载');
  },
};
type ActivityProps = {
  data: State;
  query: ActivityQuery;
  onQuery: (next: ActivityQuery) => void;
  onRefresh: () => void;
};

function PageButtons({
  offset,
  total,
  change,
}: {
  offset: number;
  total: number;
  change: (value: number) => void;
}) {
  const pages = Math.ceil(total / ACTIVITY_PAGE_SIZE);
  if (pages <= 1) return null;
  const current = Math.floor(offset / ACTIVITY_PAGE_SIZE) + 1;
  return (
    <div className="receipt-pages">
      <button
        type="button"
        className="secondary"
        disabled={current === 1}
        onClick={() => change(offset - ACTIVITY_PAGE_SIZE)}
      >
        {tr('上一页')}
      </button>
      <span className="count" aria-live="polite">
        {current} / {pages}
      </span>
      <button
        type="button"
        className="secondary"
        disabled={current >= pages}
        onClick={() => change(offset + ACTIVITY_PAGE_SIZE)}
      >
        {tr('下一页')}
      </button>
    </div>
  );
}

function Results({ id, saved }: { id: string; saved: number }) {
  const [open, setOpen] = useState(false);
  const [assets, setAssets] = useState<{ asset_id: string; relative_path: string }[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void request(`/api/history/${id}/assets`, { signal: abort.signal })
      .then((response) => response.json())
      .then((result) => {
        if (!abort.signal.aborted) setAssets(result.assets);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError((e as Error).message);
      });
    return () => abort.abort();
  }, [open, id]);
  return (
    <details
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        setAssets(undefined);
        setError('');
      }}
    >
      <summary>{tr('结果文件')}</summary>
      {open &&
        (error ? (
          <p role="alert">{error}</p>
        ) : !assets ? (
          <p role="status">{tr('正在核对来源…')}</p>
        ) : (
          <>
            {assets.map((a) => (
              <p key={a.asset_id} className="asset-source">
                {a.relative_path}
                <br />
                <code>{a.asset_id}</code>
              </p>
            ))}
            {assets.length < saved && <p>{tr('部分文件无法从历史记录确认，请查看项目素材。')}</p>}
          </>
        ))}
    </details>
  );
}

function Receipts({ data, query, onQuery, onRefresh }: ActivityProps) {
  const [confirming, setConfirming] = useState('');
  const [cancelling, setCancelling] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const { task_page: page, tasks: items } = data;
  const loading = page.status !== query.status || page.offset !== query.offset;
  const change = (status: string, offset: number) => {
    setConfirming('');
    onQuery({ ...query, status, offset });
  };
  // 取消前要求二次确认；仅对可取消回执（非下载任务）显示按钮。
  const cancel = async (taskId: string) => {
    setActionError('');
    setActionNotice('');
    setCancelling(taskId);
    try {
      await request('/api/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id: taskId }),
      });
      setConfirming('');
      setActionNotice(tr('已发送取消请求，请核对任务状态和服务商账单。'));
      onRefresh();
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setCancelling('');
    }
  };
  return (
    <section className="section task-list" aria-busy={loading}>
      <div className="section-head receipt-head">
        <h2>
          {tr('恢复码')}{' '}
          <span className="count" aria-live="polite">
            {loading ? tr('加载中…') : tr('{} 项', page.total)}
          </span>
        </h2>
        {(page.all_total > 0 || query.status !== 'all') && (
          <select
            aria-label={tr('筛选任务')}
            value={query.status}
            onChange={(e) => change(e.target.value, 0)}
          >
            <option value="all">{tr('全部任务')}</option>
            {Object.entries(taskLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
            <option value="workflow">{tr('仅工作流')}</option>
          </select>
        )}
      </div>
      {actionNotice && (
        <p className="notice" role="status">
          {actionNotice}
        </p>
      )}
      {actionError && (
        <p className="notice error" role="alert">
          {actionError}
        </p>
      )}
      {loading ? (
        <Empty>{tr('加载中…')}</Empty>
      ) : items.length ? (
        <ul aria-label={tr('待恢复任务')} className="receipts">
          {items.map((task) => (
            <li key={task.task_id}>
              <div className="receipt-state">
                <strong>
                  {task.content_pending && task.status === 'pending'
                    ? tr('已生成，待取件')
                    : taskLabels[task.status]}
                  {task.progress != null && ` · ${task.progress}%`}
                </strong>
                {task.progress != null && (
                  <progress value={task.progress} max="100" aria-label={tr('任务进度')} />
                )}
              </div>
              <div className="receipt-detail">
                <code>{task.task_id}</code>
                <span>
                  {tr('恢复工具')} <code>{task.resume_with}</code>
                </span>
                {task.resume_with === 'media_run_workflow' && (
                  <span>
                    {tr('使用原计划，仅取回结果时传')} <code>recover_only: true</code>
                  </span>
                )}
              </div>
              <div className="receipt-times">
                {task.next_poll_at != null &&
                  (task.next_poll_at >= task.expires ? (
                    <strong>{tr('到期前无法再次查询，请核对服务商记录')}</strong>
                  ) : (
                    <span>
                      {tr('建议查询')} {time.format(task.next_poll_at)}
                    </span>
                  ))}
                <span>
                  {tr('到期')} {time.format(task.expires)}
                </span>
                {task.kind !== 'download' &&
                  (confirming === task.task_id ? (
                    <span className="receipt-cancel">
                      <button
                        type="button"
                        className="secondary"
                        disabled={cancelling === task.task_id}
                        onClick={() => cancel(task.task_id)}
                      >
                        {cancelling === task.task_id ? tr('取消中…') : tr('确认取消')}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={cancelling === task.task_id}
                        onClick={() => setConfirming('')}
                      >
                        {tr('返回')}
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setActionError('');
                        setActionNotice('');
                        setConfirming(task.task_id);
                      }}
                    >
                      {tr('取消任务')}
                    </button>
                  ))}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>{page.all_total ? tr('没有符合筛选条件的任务。') : tr('暂无待恢复任务。')}</Empty>
      )}
      {!loading && (
        <PageButtons
          offset={page.offset}
          total={page.total}
          change={(offset) => change(query.status, offset)}
        />
      )}
    </section>
  );
}

export function Activity(props: ActivityProps) {
  const { data, query, onQuery } = props;
  const historyLoading = query.history_offset !== data.history.offset;
  const budget = data.config?.budget;
  return (
    <>
      <Heading overline="WORKSPACE / ACTIVITY" title={tr('任务与用量')}>
        {tr('查看当前工作区的待恢复任务和提交记录。费用来自本地配置，仅供估算。')}
      </Heading>
      <div className="summary-strip">
        <div>
          <span>{tr('待查询或恢复')}</span>
          <strong>{data.task_page.all_total}</strong>
        </div>
        <div>
          <span>{tr('已记录提交')}</span>
          <strong>{data.history.total}</strong>
        </div>
        <div>
          <span>{tr('已定价提交估算')}</span>
          <strong>{data.history.priced ? price(data.history.estimated_usd) : tr('未知')}</strong>
          <small>{tr('未知 {} 笔', data.history.total - data.history.priced)}</small>
        </div>
      </div>
      {budget && data.usage && (
        <section className="section">
          <div className="section-head">
            <h2>{tr('共享预算')}</h2>
            <small>{tr('按 UTC 结算 · 同一配置的所有项目')}</small>
          </div>
          <div className="summary-strip">
            <div>
              <span>{tr('单次上限')}</span>
              <strong>
                {budget.per_request_usd == null ? tr('未设置') : usd.format(budget.per_request_usd)}
              </strong>
            </div>
            <div>
              <span>{tr('今日预估 / 上限')}</span>
              <strong>
                {usd.format(data.usage.daily_used_usd)} /{' '}
                {budget.daily_usd == null ? '—' : usd.format(budget.daily_usd)}
              </strong>
              {data.usage.daily_remaining_usd != null && (
                <small>
                  {tr('剩余')} {usd.format(data.usage.daily_remaining_usd)}
                </small>
              )}
            </div>
            <div>
              <span>{tr('本月预估 / 上限')}</span>
              <strong>
                {usd.format(data.usage.monthly_used_usd)} /{' '}
                {budget.monthly_usd == null ? '—' : usd.format(budget.monthly_usd)}
              </strong>
              {data.usage.monthly_remaining_usd != null && (
                <small>
                  {tr('剩余')} {usd.format(data.usage.monthly_remaining_usd)}
                </small>
              )}
            </div>
          </div>
          {data.usage.profiles && Object.keys(data.usage.profiles).length > 0 && (
            <div className="usage-profiles">
              <span>{tr('按接口（今日 / 本月）')}</span>
              {(() => {
                const entries = Object.entries(data.usage.profiles ?? {});
                const max = Math.max(
                  ...entries.map(([, used]) => used.monthly_used_usd),
                  budget.monthly_usd ?? 0,
                  0.000001,
                );
                return entries.map(([name, used]) => (
                  <div className="usage-bar-row" key={name}>
                    <code>{name}</code>
                    <span className="usage-track" aria-hidden="true">
                      <i style={{ width: `${Math.min(100, (used.monthly_used_usd / max) * 100)}%` }} />
                    </span>
                    <small>
                      {usd.format(used.daily_used_usd)} / {usd.format(used.monthly_used_usd)}
                    </small>
                  </div>
                ));
              })()}
            </div>
          )}
          {data.usage.daily && data.usage.daily.length > 0 && (
            <div className="usage-daily">
              <span>{tr('最近 7 天（UTC）')}</span>
              {(() => {
                const max = Math.max(
                  ...(data.usage.daily ?? []).map((day) => day.used_usd),
                  budget.daily_usd ?? 0,
                  0.000001,
                );
                return (data.usage.daily ?? []).map((day) => (
                  <div
                    className="usage-day"
                    key={day.date}
                    role="img"
                    title={`${day.date} · ${usd.format(day.used_usd)}`}
                    aria-label={`${day.date} ${usd.format(day.used_usd)}`}
                  >
                    <i
                      style={{
                        height: `${Math.min(100, (day.used_usd / max) * 100)}%`,
                      }}
                    />
                    <small>{day.date.slice(5)}</small>
                  </div>
                ));
              })()}
            </div>
          )}
        </section>
      )}
      <Receipts {...props} />
      <section className="section" aria-busy={historyLoading}>
        <div className="section-head">
          <h2>{tr('最近的提交')}</h2>
        </div>
        {historyLoading ? (
          <Empty>{tr('加载中…')}</Empty>
        ) : data.history.items.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{tr('提交时间')}</th>
                  <th>{tr('接口 / 能力')}</th>
                  <th>{tr('状态')}</th>
                  <th>{tr('已保存 / 请求')}</th>
                  <th>{tr('估算')}</th>
                </tr>
              </thead>
              <tbody>
                {data.history.items.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{time.format(row.created)}</code>
                    </td>
                    <td>
                      <strong>{row.profile}</strong>
                      <span className="quiet">{labels[row.action] ?? row.action}</span>
                    </td>
                    <td>{statuses[row.status] ?? row.status}</td>
                    <td>
                      {row.saved} / {row.requested}
                      {row.saved > 0 && (
                        <Results key={`${data.revision}:${row.saved}`} id={row.id} saved={row.saved} />
                      )}
                    </td>
                    <td>
                      {price(row.estimated_usd)}
                      <span className="quiet">{source(row.price_source)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>{tr('还没有提交记录。首次提交后会出现在这里。')}</Empty>
        )}
        {!historyLoading && (
          <PageButtons
            offset={data.history.offset}
            total={data.history.total}
            change={(history_offset) => onQuery({ ...query, history_offset })}
          />
        )}
      </section>
    </>
  );
}
