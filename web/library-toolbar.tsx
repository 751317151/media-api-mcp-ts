import { ArrowDownWideNarrow, Columns3, Eye, EyeOff, Grid2x2, List, Search, Tags, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { tr } from './i18n.js';
import { bands, Heading } from './ui.js';

export const views = ['grid', 'flow', 'list'] as const;
export type View = (typeof views)[number];

export function LibraryToolbar({
  children,
  view,
  setView,
  blur,
  toggleBlur,
  query,
  setQuery,
  kind,
  setKind,
  tags,
  tag,
  setTag,
  sort,
  setSort,
  count,
  available,
  disabled,
}: {
  children: ReactNode;
  view: View;
  setView: (v: View) => void;
  blur: boolean;
  toggleBlur: () => void;
  query: string;
  setQuery: (value: string) => void;
  kind: string;
  setKind: (value: string) => void;
  tags: string[];
  tag: string;
  setTag: (value: string) => void;
  sort: string;
  setSort: (value: string) => void;
  count: string;
  available: boolean;
  disabled: boolean;
}) {
  const modes = [
    { key: 'grid', icon: Grid2x2, title: tr('网格视图'), label: tr('网格') },
    { key: 'flow', icon: Columns3, title: tr('瀑布流视图'), label: tr('瀑布流') },
    { key: 'list', icon: List, title: tr('列表视图'), label: tr('列表') },
  ] as const;
  const kinds = [{ key: '', label: tr('全部'), icon: undefined }, ...bands];
  return (
    <div className="library-filters">
      <Heading
        title={tr('项目素材')}
        action={
          available && (
            <div className="gallery-actions">
              <div className="asset-search">
                <Search size={16} />
                <input
                  aria-label={tr('搜索素材')}
                  value={query}
                  disabled={disabled}
                  placeholder={tr('按文件名筛选')}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && !e.nativeEvent.isComposing) setQuery('');
                  }}
                />
                {query && (
                  <button
                    type="button"
                    aria-label={tr('清空搜索')}
                    disabled={disabled}
                    onClick={() => setQuery('')}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
              <fieldset className="asset-modes" aria-label={tr('素材视图')}>
                {modes.map(({ key, icon: Icon, title, label }) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={view === key}
                    aria-label={title}
                    title={title}
                    onClick={() => setView(key)}
                  >
                    <Icon size={15} />
                    <span>{label}</span>
                  </button>
                ))}
              </fieldset>
              <button
                type="button"
                className="secondary blur-switch"
                aria-label={tr('模糊保护')}
                title={blur ? tr('关闭模糊保护') : tr('开启模糊保护')}
                aria-pressed={blur}
                onClick={toggleBlur}
              >
                {blur ? <EyeOff size={16} /> : <Eye size={16} />}
                <span>{tr('模糊保护')}</span>
              </button>
            </div>
          )
        }
      >
        <span className="asset-count" aria-live="polite">
          {count}
        </span>
        {count && ' · '}
        {tr('预览仅从本机读取')}
      </Heading>
      {available && (
        <div className="filter-row">
          <fieldset className="kind-chips" aria-label={tr('按类型筛选')}>
            {kinds.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                disabled={disabled}
                type="button"
                aria-pressed={kind === key}
                onClick={() => setKind(key)}
              >
                {Icon && <Icon size={14} />}
                {label}
              </button>
            ))}
          </fieldset>
          <select
            className="kind-menu"
            disabled={disabled}
            value={kind}
            aria-label={tr('素材类型')}
            onChange={(e) => setKind(e.target.value)}
          >
            <option value="">{tr('全部类型')}</option>
            {bands.map(({ key, label }) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          {tags.length > 0 && (
            <label className="filter-menu tag-menu">
              <Tags size={15} />
              <select
                value={tag}
                disabled={disabled}
                aria-label={tr('素材标签')}
                onChange={(e) => setTag(e.target.value)}
              >
                <option value="">{tr('全部标签')}</option>
                {tags.map((label) => (
                  <option key={label}>{label}</option>
                ))}
              </select>
            </label>
          )}
          <label className="filter-menu sort-menu">
            <ArrowDownWideNarrow size={15} />
            <select
              value={sort}
              disabled={disabled}
              aria-label={tr('排序方式')}
              onChange={(e) => setSort(e.target.value)}
            >
              <option value="newest">{tr('最新优先')}</option>
              <option value="largest">{tr('文件最大')}</option>
              <option value="name">{tr('按文件名')}</option>
            </select>
          </label>
          {children}
        </div>
      )}
      {tags.length > 0 && available && (
        <fieldset className="tag-chips" aria-label={tr('按标签筛选')}>
          {tags.slice(0, 8).map((name) => (
            <button
              key={name}
              type="button"
              disabled={disabled}
              aria-pressed={tag === name}
              title={name}
              onClick={() => setTag(tag === name ? '' : name)}
            >
              #{name}
            </button>
          ))}
        </fieldset>
      )}
    </div>
  );
}
