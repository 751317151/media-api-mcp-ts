import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { ACTIVITY_PAGE_SIZE } from '../src/core/limits.js';
import { Activity } from './activity.js';
import { initialPage, legacyStudio, localRetryDelays, request } from './api.js';
import { ConsoleShell, type Page } from './console-shell.js';
import { locale, subscribe, tr } from './i18n.js';
import { Library } from './library.js';
import { Overview } from './overview.js';
import type { Restore } from './restore.js';
import { type Reference, useTestState } from './studio-shared.js';
import { SubmissionPanel, useSubmission } from './submission.js';
import { initTheme } from './theme.js';
import type { ActivityQuery, Save, State } from './ui.js';
import { notifyTabs, useAutoStatus } from './webdav-status.js';
import './styles.css';
import './console-shell.css';
import './profiles.css';
import './models.css';
import './image-studio.css';
import './library.css';

// 配置与测试界面较大，首次进入对应页面时再加载；访问过后保持挂载以保留表单和测试状态。
const Configure = lazy(() => import('./configure.js').then((m) => ({ default: m.Configure })));
const InterfaceTest = lazy(() => import('./image-studio.js').then((m) => ({ default: m.InterfaceTest })));
// 在首次渲染前应用主题，避免先显示浅色再切换。
initTheme();

function App() {
  const lang = useSyncExternalStore(subscribe, locale);
  const [page, setPage] = useState<Page>(initialPage);
  const [data, setData] = useState<State>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [syncRefresh, setSyncRefresh] = useState(0);
  const [openSync, setOpenSync] = useState(0);
  const [activityTick, setActivityTick] = useState(0);
  const [activityQuery, setActivityQuery] = useState<ActivityQuery>({
    status: 'all',
    offset: 0,
    history_offset: 0,
  });
  const [activityBusy, setActivityBusy] = useState(false);
  const [testProfile, setTestProfile] = useState<string>();
  const [testAction, setTestAction] = useTestState(
    testProfile,
    !testProfile && legacyStudio ? 'image_to_image' : '',
  );
  const [references, setReferences] = useTestState<Reference[]>(testProfile, []);
  const [configSeen, setConfigSeen] = useState(
    page === 'config' || page === 'studio' || page === 'settings',
  );
  const [studioSeen, setStudioSeen] = useState(page === 'studio');
  const submission = useSubmission(data, page === 'activity' || page === 'studio');
  const latestRead = useRef(0);
  const autoChanged = useAutoStatus(data, setData, busy, latestRead, setSyncRefresh);
  const readFailures = useRef(0);
  const [failureCount, setFailureCount] = useState(0);
  const clearFailures = useCallback(() => {
    readFailures.current = 0;
    setFailureCount(0);
  }, []);
  const recordFailure = useCallback(() => {
    readFailures.current++;
    setFailureCount(readFailures.current);
  }, []);
  // 切换语言时同步页面语言和标题。
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.title = tr('Media API MCP · 本地控制台');
  }, [lang]);
  useEffect(() => {
    if (page === 'config' || page === 'studio' || page === 'settings') setConfigSeen(true);
    if (page === 'studio') setStudioSeen(true);
  }, [page]);
  // Refresh shared counters, receipt progress and active submissions while on the activity page.
  useEffect(() => {
    if (busy || activityBusy) return;
    const failures = failureCount;
    const active = !!data?.active_requests.length;
    const pending = !!data?.task_page.pollable;
    if (data ? page !== 'activity' || (!active && !pending && !failures) : !failures) return;
    const refreshState = () => {
      if (document.hidden) return;
      // 首次读取失败时还没有任何状态，需要重新读取完整状态；已有状态时只刷新轻量活动信息。
      if (data) setActivityTick((n) => n + 1);
      else setRefresh((n) => n + 1);
    };
    const update = () => {
      if (document.hidden) return;
      clearFailures();
      refreshState();
    };
    const delay = failures ? localRetryDelays[failures - 1] : active ? 2500 : 5000;
    const timer = delay === undefined ? undefined : window.setTimeout(refreshState, delay);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('online', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('online', update);
    };
  }, [page, data, busy, activityBusy, failureCount, clearFailures]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh rereads the workspace on demand.
  useEffect(() => {
    const abort = new AbortController();
    const readId = ++latestRead.current;
    setBusy(true);
    setError('');
    void request('/api/state?paged=1', { signal: abort.signal })
      .then((r) => r.json())
      .then((next) => {
        if (!abort.signal.aborted && latestRead.current === readId) {
          clearFailures();
          setData(next);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted && latestRead.current === readId) {
          recordFailure();
          setError(e.message);
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [refresh, syncRefresh]);
  // 切换页面或筛选时取消旧请求。修订号改变时一起替换配置和预算，保留编辑器内的草稿。
  const activityRevision = page === 'activity' && !busy ? data?.revision : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 定时器和取消操作都可触发读取。
  useEffect(() => {
    if (!activityRevision) {
      setActivityBusy(false);
      return;
    }
    const abort = new AbortController();
    const { signal } = abort;
    const readId = latestRead.current;
    const { status, offset, history_offset } = activityQuery;
    const params = new URLSearchParams({
      status,
      offset: String(offset),
      history_offset: String(history_offset),
    });
    const obsolete = () => signal.aborted || latestRead.current !== readId;
    setActivityBusy(true);
    async function loadActivity() {
      const response = await request(`/api/activity?${params}`, { signal });
      const update = (await response.json()) as Pick<
        State,
        'revision' | 'task_page' | 'tasks' | 'history' | 'usage' | 'active_requests'
      >;
      if (obsolete()) return;
      const workspace: State | undefined =
        update.revision !== activityRevision
          ? await (await request(`/api/state?paged=1&${params}`, { signal })).json()
          : undefined;
      if (obsolete()) return;
      const next = workspace ?? update;
      // 末页任务完成或记录到期后退回最后一个仍有内容的页面。
      const lastOffset = (total: number) =>
        Math.max(0, Math.ceil(total / ACTIVITY_PAGE_SIZE) - 1) * ACTIVITY_PAGE_SIZE;
      const taskOffset = Math.min(offset, lastOffset(next.task_page.total));
      const historyOffset = Math.min(history_offset, lastOffset(next.history.total));
      if (taskOffset !== offset || historyOffset !== history_offset)
        setActivityQuery({ status, offset: taskOffset, history_offset: historyOffset });
      clearFailures();
      setError('');
      setData(
        (current) => workspace ?? (current ? { ...current, ...update, usage: update.usage } : current),
      );
    }
    void loadActivity()
      .catch((e) => {
        if (obsolete()) return;
        recordFailure();
        setError((e as Error).message);
      })
      .finally(() => {
        if (!signal.aborted) setActivityBusy(false);
      });
    return () => abort.abort();
  }, [activityRevision, activityQuery, activityTick, clearFailures, recordFailure]);
  async function applyConfigResponse(pending: Promise<Response>) {
    const started = latestRead.current;
    const next: State = await (await pending).json();
    notifyTabs(next.webdav && !next.auto_sync ? 'manual' : 'workspace');
    // 写入已成功，但等待响应期间另一页可能又保存了配置。只用重新读取的快照更新工作区。
    if (started !== latestRead.current) {
      setSyncRefresh((n) => n + 1);
      return next;
    }
    latestRead.current++;
    clearFailures();
    setError('');
    setData(next);
    // 配置接口只返回默认第一页。即使修订号没变，也要按当前筛选和页码重新读取活动。
    setActivityTick((n) => n + 1);
    return next;
  }
  const save: Save = async (json, revision, { credential, remove, confirm_history } = {}) => {
    const r = request('/api/config', {
      method: remove ? 'DELETE' : 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        remove ? { profile: remove, revision } : { config: json, revision, credential, confirm_history },
      ),
    });
    return applyConfigResponse(r);
  };
  const restore: Restore = async (input) => {
    const r = request('/api/config/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return applyConfigResponse(r);
  };
  // 立即同步也可能改写本地配置，使用返回的快照刷新整个控制台。
  const webdavAction = async (
    action: 'sync' | 'push' | 'pull',
    revision: string,
    connection_revision: string,
    force = false,
    confirm_history?: string,
    remote_revision?: string,
  ) => {
    const r = request('/api/webdav', {
      method: 'POST',
      // 立即同步还需先核对两端版本，再执行上传或拉取。
      timeoutMs: action === 'sync' ? 120_000 : 85_000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        revision,
        connection_revision,
        force,
        confirm_history,
        remote_revision,
      }),
    });
    return applyConfigResponse(r);
  };
  return (
    <ConsoleShell
      page={page}
      data={data}
      busy={busy}
      onNavigate={(key) => {
        if (key === 'library') setTestProfile(undefined);
        setPage(key);
      }}
      onRefresh={() => {
        clearFailures();
        submission.refresh();
        setRefresh((x) => x + 1);
      }}
    >
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {data?.auto_sync?.result === 'locked' && (
        <div className="notice sync-conflict" role="status">
          <span>{tr('WebDAV 已锁定，上传和拉取已暂停。')}</span>
          <button
            className="secondary"
            type="button"
            onClick={() => {
              setPage('settings');
              setOpenSync((n) => n + 1);
            }}
          >
            {tr('查看同步设置')}
          </button>
        </div>
      )}
      {data?.auto_sync?.result === 'conflict' && (
        <div className="notice error sync-conflict" role="alert">
          <span>{tr('WebDAV 同步冲突，已保留本机和远端配置。')}</span>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setPage('settings');
              setOpenSync((n) => n + 1);
            }}
          >
            {tr('处理同步冲突')}
          </button>
        </div>
      )}
      {data &&
        (configSeen ||
          data.auto_sync?.remote?.unlock ||
          page === 'config' ||
          page === 'studio' ||
          page === 'settings') && (
          <div hidden={page !== 'config' && page !== 'studio' && page !== 'settings'}>
            <Suspense fallback={<p className="loading">{tr('正在载入配置界面…')}</p>}>
              <Configure
                data={data}
                save={save}
                restore={restore}
                webdav={webdavAction}
                unlock={async (input) => {
                  const next = await applyConfigResponse(
                    request('/api/webdav/unlock', {
                      method: 'POST',
                      timeoutMs: 85000,
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify(input),
                    }),
                  );
                  notifyTabs('connection');
                  if (!next.webdav?.synced) {
                    setPage('settings');
                    setOpenSync((n) => n + 1);
                  }
                  return next;
                }}
                openSync={openSync}
                autoChanged={autoChanged}
                testing={page === 'studio'}
                system={page === 'settings'}
                onTest={(active, name) => {
                  if (active) setTestProfile(name);
                  setPage(active ? 'studio' : 'config');
                }}
              />
            </Suspense>
          </div>
        )}
      {data && (
        <>
          {(page === 'activity' || page === 'studio') && (
            <SubmissionPanel tracking={submission} activity={page === 'activity'} />
          )}
          {(studioSeen || page === 'studio') && (
            <div hidden={page !== 'studio'}>
              <Suspense fallback={<p className="loading">{tr('正在载入测试界面…')}</p>}>
                <InterfaceTest
                  tracking={submission}
                  onlyProfile={testProfile}
                  action={testAction}
                  setAction={setTestAction}
                  data={data}
                  references={references}
                  setReferences={setReferences}
                  onLibrary={() => setPage('library')}
                  onConfig={() => setPage('config')}
                  onFinish={() => setRefresh((x) => x + 1)}
                />
              </Suspense>
            </div>
          )}
        </>
      )}
      {data ? (
        page === 'overview' ? (
          <Overview data={data} onConfig={() => setPage('config')} />
        ) : page === 'config' || page === 'studio' || page === 'settings' ? null : page === 'activity' ? (
          <Activity
            key={refresh}
            data={data}
            query={activityQuery}
            onQuery={setActivityQuery}
            onRefresh={() => {
              setActivityTick((x) => x + 1);
              submission.refresh();
            }}
          />
        ) : (
          <Library
            // 后台同步保留筛选、选择和标签草稿。显式刷新或素材目录变化才重建列表。
            key={JSON.stringify([
              refresh,
              !!data.config,
              data.config?.output,
              data.config?.outputs?.video,
              data.config?.outputs?.audio,
            ])}
            onUse={(item, revision) => {
              const reference = {
                id: crypto.randomUUID(),
                name: item.name,
                revision,
                bytes: item.bytes,
                output: data.config?.output ?? 'art_source/images',
              };
              setReferences(
                references.some((r) => 'output' in r && r.name === item.name)
                  ? references.map((r) => ('output' in r && r.name === item.name ? reference : r))
                  : [...references, reference],
              );
              const targets = ['image_to_image', 'edit', 'image_video'];
              if (!targets.includes(testAction)) {
                const match =
                  testProfile &&
                  targets.find((a) =>
                    data.models.some((m) => m.profile === testProfile && m.capability === a),
                  );
                setTestAction(match || 'image_to_image');
              }
              setPage('studio');
            }}
          />
        )
      ) : !error ? (
        <p role="status" className="loading">
          {tr('正在读取工作区…')}
        </p>
      ) : null}
    </ConsoleShell>
  );
}
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
