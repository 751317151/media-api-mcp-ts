import {
  ArrowUpRight,
  Check,
  FlaskConical,
  FolderClosed,
  History,
  Images,
  Languages,
  LayoutGrid,
  LoaderCircle,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  Settings2,
  Sun,
  X,
} from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { locale, setLocale, tr } from './i18n.js';
import { usePreference } from './preference.js';
import { cycleTheme, subscribe, themeSnapshot } from './theme.js';
import { rootName, type State } from './ui.js';

export type Page = 'overview' | 'config' | 'studio' | 'activity' | 'library' | 'settings';
type Navigate = (page: Page) => void;

function pages() {
  return [
    { key: 'overview', label: tr('能力总览'), short: 'Overview', icon: LayoutGrid, group: tr('工作区') },
    { key: 'library', label: tr('项目素材'), short: 'Assets', icon: Images },
    { key: 'activity', label: tr('任务与用量'), short: 'Activity', icon: History },
    { key: 'config', label: tr('接口配置'), short: 'Profiles', icon: Settings2, group: tr('管理') },
    { key: 'settings', label: tr('系统设置'), short: 'Settings', icon: Settings },
  ] as const;
}

function QuickJump({ page, onNavigate }: { page: Page; onNavigate: Navigate }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const needle = query.trim().toLowerCase();
  const results = [
    ...pages(),
    { key: 'studio', label: tr('测试接口'), icon: FlaskConical } as const,
  ].filter(({ key, label }) => key.includes(needle) || label.toLowerCase().includes(needle));
  const active = results[index];

  const open = useCallback(() => {
    setIndex(0);
    setQuery('');
    dialog.current?.showModal();
    search.current?.focus();
  }, []);

  function choose(key: Page) {
    dialog.current?.close();
    onNavigate(key);
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' || event.isComposing) return;
      if (document.querySelector('dialog[open]') && !dialog.current?.open) return;
      event.preventDefault();
      if (dialog.current?.open) dialog.current.close();
      else open();
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [open]);

  return (
    <>
      <button
        className="jump-trigger"
        type="button"
        aria-label={tr('快速跳转')}
        title={tr('快速跳转')}
        aria-keyshortcuts="Control+k Meta+k"
        onClick={open}
      >
        <Search size={16} />
        <span>{tr('快速跳转')}</span>
        <kbd>Ctrl K</kbd>
      </button>
      <dialog className="jump-dialog" aria-label={tr('快速跳转')} ref={dialog}>
        <div className="jump-search">
          <Search size={19} />
          <input
            type="text"
            role="combobox"
            autoComplete="off"
            aria-expanded="true"
            aria-controls="page-matches"
            aria-label={tr('搜索页面')}
            aria-activedescendant={active ? `jump-${active.key}` : undefined}
            ref={search}
            placeholder={tr('搜索页面')}
            value={query}
            onChange={(e) => {
              setIndex(0);
              setQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !results.length) return;
              if (e.key === 'Enter' && active) {
                // 关闭 dialog 会把焦点还给触发按钮，阻止同一次 Enter 再次激活它。
                e.preventDefault();
                choose(active.key);
              }
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                const next = (index + results.length + (e.key === 'ArrowDown' ? 1 : -1)) % results.length;
                setIndex(next);
                document.getElementById(`jump-${results[next]?.key}`)?.scrollIntoView({ block: 'nearest' });
              }
            }}
          />
          <button type="button" aria-label={tr('关闭')} onClick={() => dialog.current?.close()}>
            <X size={18} />
          </button>
        </div>
        <div id="page-matches" role="listbox" aria-label={tr('控制台页面')}>
          {results.map(({ key, label, icon: Icon }, i) => (
            <button
              type="button"
              tabIndex={-1}
              role="option"
              id={`jump-${key}`}
              key={key}
              aria-selected={i === index}
              onPointerMove={() => setIndex(i)}
              onClick={() => choose(key)}
            >
              <Icon size={17} />
              {label}
              {page === key ? <Check size={15} /> : <ArrowUpRight size={15} />}
            </button>
          ))}
        </div>
        {!results.length && <p role="status">{tr('没有匹配的页面')}</p>}
      </dialog>
    </>
  );
}

export function ConsoleShell({
  children,
  page,
  data,
  busy,
  onNavigate,
  onRefresh,
}: {
  children: ReactNode;
  page: Page;
  data: State | undefined;
  busy: boolean;
  onNavigate: Navigate;
  onRefresh: () => void;
}) {
  const theme = useSyncExternalStore(subscribe, themeSnapshot).split(':')[0];
  const ThemeIcon = theme === 'system' ? Monitor : theme === 'dark' ? Moon : Sun;
  const appearance = theme === 'system' ? tr('跟随系统') : theme === 'dark' ? tr('深色') : tr('浅色');
  const lang = locale();
  const [sidebar, setSidebar] = usePreference(
    'media-console-sidebar',
    ['full', 'compact'] as const,
    'full',
  );
  const compact = sidebar === 'compact';
  const toggle = compact ? tr('展开侧边栏') : tr('收起侧边栏');
  const lastPage = useRef(page);
  useLayoutEffect(() => {
    if (lastPage.current === page) return;
    lastPage.current = page;
    window.scrollTo(0, 0);
  }, [page]);
  const current = page === 'studio' ? 'config' : page;
  const project = data ? rootName(data.root) : tr('本地项目');
  const version = `v${data?.version ?? '0.2.0'}`;
  return (
    <div className={`shell ${sidebar}`}>
      <a className="skip-link" href="#main">
        {tr('跳到主要内容')}
      </a>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg width="27" height="27" viewBox="0 0 32 32" fill="none">
              <title>Media API</title>
              <path
                d="M4 22V10a2 2 0 0 1 3-1.7l9 5.5 9-5.5a2 2 0 0 1 3 1.7v12"
                stroke="currentColor"
                strokeWidth="4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path d="M12 18 20 22.5 12 27Z" fill="currentColor" />
            </svg>
          </span>
          <div>
            <strong>Media API</strong>
            <small>{tr('MCP 控制台')}</small>
          </div>
          <button
            className="collapse"
            type="button"
            aria-expanded={!compact}
            aria-label={toggle}
            title={toggle}
            onClick={() => setSidebar(compact ? 'full' : 'compact')}
          >
            {compact ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        </div>
        <QuickJump page={page} onNavigate={onNavigate} />
        <nav aria-label={tr('控制台页面')}>
          {pages().map((item) => {
            const { key, label, icon: Icon } = item;
            return (
              <div className="nav-entry" key={key}>
                {'group' in item && <span className="nav-section">{item.group}</span>}
                <button
                  type="button"
                  className={current === key ? 'nav active' : 'nav'}
                  title={label}
                  aria-label={label}
                  aria-current={current === key ? 'page' : undefined}
                  onClick={() => onNavigate(key)}
                >
                  <Icon size={18} />
                  <span className="nav-name">{label}</span>
                  {lang === 'en' && <span className="nav-short">{item.short}</span>}
                </button>
              </div>
            );
          })}
        </nav>
        <div className="workspace-identity" title={data?.root}>
          <FolderClosed size={17} />
          <div>
            <strong>{project}</strong>
            <small>{data?.root ?? 'Media API MCP'}</small>
          </div>
        </div>
        <div className="sidebar-tools">
          <button
            type="button"
            className="theme-toggle"
            title={`${tr('切换主题')} · ${appearance}`}
            aria-label={tr('切换主题')}
            onClick={cycleTheme}
          >
            <ThemeIcon size={17} />
            <span>{appearance}</span>
          </button>
          <button
            type="button"
            title={lang === 'zh' ? 'English' : '中文'}
            aria-label={tr('切换界面语言')}
            onClick={() => setLocale(lang === 'zh' ? 'en' : 'zh')}
          >
            <Languages size={17} />
            <span>{lang === 'zh' ? 'English' : '中文'}</span>
          </button>
          <button
            type="button"
            className="refresh"
            aria-label={tr('刷新工作区')}
            title={tr('刷新工作区')}
            disabled={busy}
            onClick={onRefresh}
          >
            {busy ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
          </button>
        </div>
        <div className="sidebar-footer" title={`${tr('仅本机访问')} · ${version}`}>
          <i />
          <span>{tr('仅本机访问')}</span>
          <small>{version}</small>
        </div>
      </aside>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
