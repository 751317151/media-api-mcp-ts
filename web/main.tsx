import {
  GalleryHorizontalEnd,
  History,
  Languages,
  LayoutGrid,
  LoaderCircle,
  Monitor,
  Moon,
  Radio,
  RefreshCw,
  Settings2,
  Sun,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity } from './activity.js';
import { initialPage, legacyStudio, localRetryDelays, request } from './api.js';
import { locale, setLocale, subscribe, tr } from './i18n.js';
import type { Reference } from './image-studio.js';
import { Library } from './library.js';
import { Overview } from './overview.js';
import { SubmissionPanel, useSubmission } from './submission.js';
import { cycleTheme, initTheme, subscribe as subscribeTheme, themeSnapshot } from './theme.js';
import { rootName, type Save, type State } from './ui.js';
import './styles.css';
import './profiles.css';
import './models.css';
import './image-studio.css';

// 配置与测试界面较大，首次进入对应页面时再加载；访问过后保持挂载以保留表单和测试状态。
const Configure = lazy(() => import('./configure.js').then((m) => ({ default: m.Configure })));
const InterfaceTest = lazy(() => import('./image-studio.js').then((m) => ({ default: m.InterfaceTest })));
// 在首次渲染前应用主题，避免先显示浅色再切换。
initTheme();

type Page = 'overview' | 'config' | 'studio' | 'activity' | 'library';
// 用 getter 让语言切换后立即生效，避免模块加载时就把文案固定为某一种语言。
const tabs = [
  {
    key: 'overview',
    get label() {
      return tr('能力总览');
    },
    icon: LayoutGrid,
  },
  {
    key: 'config',
    get label() {
      return tr('接口配置');
    },
    icon: Settings2,
  },
  {
    key: 'activity',
    get label() {
      return tr('任务与用量');
    },
    icon: History,
  },
  {
    key: 'library',
    get label() {
      return tr('项目素材');
    },
    icon: GalleryHorizontalEnd,
  },
] as const;

function App() {
  const lang = useSyncExternalStore(subscribe, locale);
  const theme = useSyncExternalStore(subscribeTheme, themeSnapshot).split(':')[0] ?? 'system';
  const ThemeIcon = theme === 'system' ? Monitor : theme === 'dark' ? Moon : Sun;
  const [page, setPage] = useState<Page>(initialPage);
  const [data, setData] = useState<State>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [activityTick, setActivityTick] = useState(0);
  const [testAction, setTestAction] = useState(legacyStudio ? 'image_to_image' : '');
  const [references, setReferences] = useState<Reference[]>([]);
  const [configSeen, setConfigSeen] = useState(page === 'config' || page === 'studio');
  const [studioSeen, setStudioSeen] = useState(page === 'studio');
  const submission = useSubmission(data, page === 'activity' || page === 'studio');
  const latestRead = useRef(0);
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
    if (page === 'config' || page === 'studio') setConfigSeen(true);
    if (page === 'studio') setStudioSeen(true);
  }, [page]);
  // Refresh shared counters, receipt progress and active submissions while on the activity page.
  useEffect(() => {
    if (busy) return;
    const failures = failureCount;
    const active = !!data?.active_requests.length;
    const pending =
      page === 'activity' &&
      !!data?.tasks.some((task) => task.status === 'pending' || task.status === 'in_use');
    if (data ? page !== 'activity' || (!active && !pending) : !failures) return;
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
  }, [page, data, busy, failureCount, clearFailures]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh rereads the workspace on demand.
  useEffect(() => {
    const abort = new AbortController();
    const readId = ++latestRead.current;
    setBusy(true);
    setError('');
    void request('/api/state', { signal: abort.signal })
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
  }, [refresh]);
  // 自动刷新只请求轻量活动状态，避免重复解析配置、发现模型和读取完整配置。
  useEffect(() => {
    if (!activityTick) return;
    const abort = new AbortController();
    const readId = latestRead.current;
    void request('/api/activity', { signal: abort.signal })
      .then((r) => r.json())
      .then((next: Partial<State>) => {
        if (abort.signal.aborted || latestRead.current !== readId) return;
        clearFailures();
        setError('');
        setData((current) =>
          current
            ? {
                ...current,
                active_requests: next.active_requests ?? current.active_requests,
                receipts: next.receipts ?? current.receipts,
                tasks: next.tasks ?? current.tasks,
                usage: next.usage,
                history: next.history ?? current.history,
              }
            : current,
        );
      })
      .catch((e) => {
        if (abort.signal.aborted || latestRead.current !== readId) return;
        recordFailure();
        setError((e as Error).message);
      });
    return () => abort.abort();
  }, [activityTick, clearFailures, recordFailure]);
  const save: Save = async (json, revision, credential, remove) => {
    const r = await request('/api/config', {
      method: remove ? 'DELETE' : 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(remove ? { profile: remove, revision } : { config: json, revision, credential }),
    });
    const next = await r.json();
    latestRead.current++;
    clearFailures();
    setError('');
    setData(next);
    return next as State;
  };
  const restore = async (revision: string) => {
    const r = await request('/api/config/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision }),
    });
    const next = await r.json();
    latestRead.current++;
    clearFailures();
    setError('');
    setData(next);
    return next as State;
  };
  // 执行 WebDAV 上传或拉取，并用返回的最新状态刷新整个控制台。
  const webdavAction = async (action: 'push' | 'pull', revision: string, force = false) => {
    const r = await request('/api/webdav', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, revision, force }),
    });
    const next = await r.json();
    latestRead.current++;
    clearFailures();
    setError('');
    setData(next);
    return next as State;
  };
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <Radio size={22} />
          </div>
          <div>
            <strong>Media API</strong>
            <small>{tr('MCP 控制台')}</small>
          </div>
        </div>
        <div className="workspace-identity">
          <span className="eyebrow">WORKSPACE</span>
          <strong title={data?.root}>{data ? rootName(data.root) : tr('本地项目')}</strong>
        </div>
        <nav aria-label={tr('控制台页面')}>
          {tabs.map(({ key, label, icon: Icon }) => (
            <button
              type="button"
              key={key}
              className={`nav ${key === (page === 'studio' ? 'config' : page) ? 'active' : ''}`}
              aria-current={key === (page === 'studio' ? 'config' : page) ? 'page' : undefined}
              onClick={() => setPage(key)}
            >
              <Icon size={18} />
              {label}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <i />
          {tr('仅本机访问')}
          <span>v{data?.version ?? '0.2.0'}</span>
        </div>
      </aside>
      <main id="main">
        <div className="top-row">
          <span className="workspace-path" title={data?.root}>
            {data?.root ?? 'Media API MCP'}
          </span>
          <button
            type="button"
            aria-label={tr('切换主题')}
            className="secondary theme-toggle"
            onClick={cycleTheme}
          >
            <ThemeIcon size={16} />
            <span>{theme === 'system' ? tr('跟随系统') : theme === 'dark' ? tr('深色') : tr('浅色')}</span>
          </button>
          <button
            type="button"
            aria-label={tr('切换界面语言')}
            className="secondary"
            onClick={() => setLocale(lang === 'zh' ? 'en' : 'zh')}
          >
            <Languages size={16} />
            <span>{lang === 'zh' ? 'English' : '中文'}</span>
          </button>
          <button
            type="button"
            aria-label={tr('刷新工作区')}
            className="secondary refresh"
            disabled={busy}
            onClick={() => {
              clearFailures();
              submission.refresh();
              setRefresh((x) => x + 1);
            }}
          >
            {busy ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
            <span>{tr('刷新')}</span>
          </button>
        </div>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        {data && (configSeen || page === 'config' || page === 'studio') && (
          <div hidden={page !== 'config' && page !== 'studio'}>
            <Suspense fallback={<p className="loading">{tr('正在载入配置界面…')}</p>}>
              <Configure
                data={data}
                save={save}
                restore={restore}
                webdav={webdavAction}
                testing={page === 'studio'}
                onTest={(active) => setPage(active ? 'studio' : 'config')}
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
          ) : page === 'config' || page === 'studio' ? null : page === 'activity' ? (
            <Activity data={data} onRefresh={() => setActivityTick((x) => x + 1)} />
          ) : (
            <Library
              key={refresh}
              onUse={(item, revision) => {
                const reference = {
                  id: crypto.randomUUID(),
                  name: item.name,
                  revision,
                  bytes: item.bytes,
                  output: data.config?.output ?? 'art_source/images',
                };
                setReferences((current) =>
                  current.some((r) => 'output' in r && r.name === item.name)
                    ? current.map((r) => ('output' in r && r.name === item.name ? reference : r))
                    : [...current, reference],
                );
                if (!['edit', 'image_video', 'image_to_image'].includes(testAction))
                  setTestAction('image_to_image');
                setPage('studio');
              }}
            />
          )
        ) : !error ? (
          <p role="status" className="loading">
            {tr('正在读取工作区…')}
          </p>
        ) : null}
      </main>
    </div>
  );
}
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
