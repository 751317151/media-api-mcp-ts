import { type Dispatch, type RefObject, type SetStateAction, useEffect, useRef } from 'react';
import type { AutoStatus } from '../src/core/webdav-plan.js';
import { request } from './api.js';
import type { State } from './ui.js';

// 同源页面只交换变更类型。接收页始终使用自己的会话重新读取本机状态。
type Change = 'connection' | 'workspace' | 'manual';
let updates: BroadcastChannel | undefined;
let subscribers = 0;

export function notifyTabs(change: Change) {
  updates?.postMessage(change);
}

export function watchTabs(onChange: (change: Change) => void) {
  // 共享一个通道，避免同一页面的两个监听器互相通知。
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    updates ??= new BroadcastChannel('media-console');
  } catch {
    // 浏览器禁止跨页通信时，本页仍可手动刷新并读取自动同步进度。
    return;
  }
  function receive({ data }: MessageEvent) {
    if (data === 'connection' || data === 'workspace' || data === 'manual') onChange(data);
  }
  subscribers++;
  updates.addEventListener('message', receive);
  return () => {
    updates?.removeEventListener('message', receive);
    if (--subscribers === 0) {
      updates?.close();
      updates = undefined;
    }
  };
}

// 浏览器只读取本机进度。启动和保存由服务端处理，空闲时不设轮询定时器。
export function useAutoStatus(
  data: State | undefined,
  setData: Dispatch<SetStateAction<State | undefined>>,
  busy: boolean,
  latestRead: RefObject<number>,
  setRefresh: Dispatch<SetStateAction<number>>,
) {
  const opened = useRef(false);
  const mismatch = useRef<string | undefined>(undefined);
  const status = data?.auto_sync;
  const revision = data?.revision;
  // 本页可能尚未开启自动同步。其他页面保存连接时也要读取最新的进度。
  useEffect(() => watchTabs(() => setRefresh((n) => n + 1)), [setRefresh]);
  useEffect(() => {
    if (!revision || busy) return;
    const first = !opened.current;
    opened.current = true;
    if (!status) {
      mismatch.current = undefined;
      return;
    }
    const abort = new AbortController();
    const readId = latestRead.current;
    const obsolete = () => abort.signal.aborted || readId !== latestRead.current;
    let timer: number | undefined;
    let reading = false;
    const schedule = () => {
      const fast = status.result === 'checking' || status.result === 'scheduled';
      if (!fast && status.result !== 'retry') return;
      const delay = fast ? 1000 : Math.max(1000, (status.retry_at ?? Date.now() + 5000) - Date.now());
      timer = window.setTimeout(() => void read(), delay);
    };
    async function read() {
      if (reading || document.hidden) return;
      reading = true;
      try {
        const response = await request('/api/webdav/auto', {
          signal: abort.signal,
          method: 'GET',
          timeoutMs: 10000,
        });
        const next: AutoStatus | null = await response.json();
        if (obsolete()) return;
        // 读取工作区期间可能恰好完成拉取。即使进度没变，也需核对两个快照的修订号。
        // 如果磁盘由其他进程更新，不能因旧进度反复加载同一份配置。
        const local = next?.remote?.local_revision;
        const pair = local && local !== revision ? `${revision}:${local}` : undefined;
        const reconcile = pair && mismatch.current !== pair;
        mismatch.current = pair;
        if (reconcile) {
          setRefresh((n) => n + 1);
          return;
        }
        if (
          next?.checked_at !== status?.checked_at ||
          next?.remote?.local_revision !== status?.remote?.local_revision ||
          next?.result !== status?.result ||
          next?.connection_revision !== status?.connection_revision
        ) {
          setData((current) => current && { ...current, auto_sync: next ?? undefined });
          return;
        }
      } catch {
        // 本地服务短暂不可达时保留上次状态，避免自动重发写请求。
      } finally {
        reading = false;
      }
      if (!obsolete() && !document.hidden) schedule();
    }
    function resume() {
      window.clearTimeout(timer);
      if (!document.hidden) void read();
    }
    document.addEventListener('visibilitychange', resume);
    // 连接保存后的状态快照也可能跨过一次拉取。终态没有轮询，必须立即核对这个差异。
    const local = status.remote?.local_revision;
    if (first || (local && local !== revision && mismatch.current !== `${revision}:${local}`)) void read();
    else schedule();
    return () => {
      abort.abort();
      document.removeEventListener('visibilitychange', resume);
      window.clearTimeout(timer);
    };
  }, [revision, busy, latestRead, setData, setRefresh, status]);

  return (connection_revision?: string) => {
    // 保存连接时正在返回的工作区快照可能仍携带旧连接的进度。
    latestRead.current++;
    setRefresh((n) => n + 1);
    notifyTabs('connection');
    setData(
      (current) =>
        current && {
          ...current,
          auto_sync: connection_revision ? { result: 'checking', connection_revision } : undefined,
        },
    );
  };
}
