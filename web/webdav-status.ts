import { type Dispatch, type RefObject, type SetStateAction, useEffect, useRef } from 'react';
import type { AutoStatus } from '../src/core/webdav-plan.js';
import { request } from './api.js';
import type { State } from './ui.js';

// 新打开的页面触发一次核对。此后的轻量轮询只读本地进度，远端定时器属于服务端。
export function useAutoStatus(
  data: State | undefined,
  setData: Dispatch<SetStateAction<State | undefined>>,
  busy: boolean,
  latestRead: RefObject<number>,
  setRefresh: Dispatch<SetStateAction<number>>,
) {
  const opened = useRef(false);
  const status = data?.auto_sync;
  const revision = data?.revision;
  useEffect(() => {
    if (!revision || busy) return;
    const first = !opened.current;
    opened.current = true;
    if (!status) return;
    const abort = new AbortController();
    const readId = latestRead.current;
    const obsolete = () => abort.signal.aborted || readId !== latestRead.current;
    let timer: number;
    const schedule = () => {
      const fast = status.result === 'checking' || status.result === 'scheduled';
      timer = window.setTimeout(() => void read(false), fast ? 1000 : 5000);
    };
    async function read(check: boolean) {
      if (!check && document.hidden) {
        schedule();
        return;
      }
      try {
        const response = await request('/api/webdav/auto', {
          signal: abort.signal,
          method: check ? 'POST' : 'GET',
          timeoutMs: check ? 120000 : 10000,
        });
        const next: AutoStatus | null = await response.json();
        if (obsolete()) return;
        if (
          next?.checked_at !== status?.checked_at ||
          next?.result !== status?.result ||
          next?.connection_revision !== status?.connection_revision
        ) {
          // 只在磁盘修订号变化时重读工作区。各编辑器会保留未保存的草稿并提示过期。
          if (next?.remote?.local_revision && next.remote.local_revision !== revision) {
            setRefresh((n) => n + 1);
          } else {
            setData((current) => current && { ...current, auto_sync: next ?? undefined });
          }
          return;
        }
      } catch {
        // 本地服务短暂不可达时保留上次状态，避免自动重发写请求。
      }
      if (!obsolete()) schedule();
    }
    if (first) void read(true);
    else schedule();
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [revision, busy, latestRead, setData, setRefresh, status]);

  return (connection_revision?: string) => {
    setData(
      (current) =>
        current && {
          ...current,
          auto_sync: connection_revision ? { result: 'checking', connection_revision } : undefined,
        },
    );
  };
}
