import { Check, ChevronLeft, ChevronRight, Copy, Download, Images, Maximize2, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GALLERY_PAGE_SIZE, MAX_TAG_BATCH } from '../src/core/limits.js';
import { request } from './api.js';
import { AssetListHeader, AssetTile, fileSize, type Item } from './asset-gallery.js';
import { tr } from './i18n.js';
import { ImageViewer } from './image-viewer.js';
import { LibraryToolbar, views } from './library-toolbar.js';
import { usePreference } from './preference.js';
import { Empty, labels, time } from './ui.js';

type FilesResponse = {
  items: Item[];
  total: number;
  all_total: number;
  next_offset: number | null;
  next_cursor?: string | null;
  tags: string[];
};
type TagChange = { asset_id: string; tags: string[] };

function Prompt({ value }: { value?: string }) {
  const [result, setResult] = useState<'copied' | 'failed'>();
  return (
    <section className="asset-prompt" aria-label={tr('提示词')}>
      <div>
        <strong>{tr('提示词')}</strong>
        {value && (
          <button
            type="button"
            className="copy-prompt"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(value);
                setResult('copied');
              } catch {
                setResult('failed');
              }
            }}
          >
            {result === 'copied' ? <Check size={14} /> : <Copy size={14} />}
            {result === 'copied' ? tr('已复制') : tr('复制提示词')}
          </button>
        )}
      </div>
      <p className={value ? '' : 'quiet'}>{value || tr('没有可用的提示词记录。')}</p>
      {result === 'failed' && <small role="status">{tr('复制失败，请选中文本手动复制。')}</small>}
    </section>
  );
}

function AssetSource({ id, image }: { id: string; image: boolean }) {
  const [info, setInfo] = useState<{
    status: string;
    model?: string;
    profile?: string;
    capability?: string;
    history_id?: string;
    prompt?: string;
    created?: number;
    inputs?: { position: number; type: string; asset_id?: string; relative_path?: string }[];
  }>();
  useEffect(() => {
    const ctrl = new AbortController();
    void request('/api/provenance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset_id: id }),
      signal: ctrl.signal,
    })
      .then((r) => r.json())
      .then((res) => {
        if (!ctrl.signal.aborted) setInfo(res);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setInfo({ status: 'unknown' });
      });
    return () => ctrl.abort();
  }, [id]);
  if (!info) return <p>{tr('正在核对来源…')}</p>;
  return (
    <>
      {image && <Prompt value={info.prompt} />}
      {info.status !== 'known' ? (
        <p className="quiet">{tr('来源未知')}</p>
      ) : (
        <section className="asset-source" aria-label={tr('生成来源')}>
          <strong>{tr('生成来源')}</strong>
          <p>
            {info.profile} · {labels[info.capability ?? '']} · {info.model || tr('默认模型')}
          </p>
          {info.created && (
            <p>
              {tr('提交时间')} · {time.format(info.created)}
            </p>
          )}
          <small>
            {tr('提交记录')} {info.history_id}
          </small>
          {!!info.inputs?.length && (
            <>
              <p>{tr('按提交顺序排列的参考素材')}</p>
              <ol>
                {info.inputs.map((input) => (
                  <li key={input.position}>
                    {input.type === 'external' ? (
                      tr('外部上传')
                    ) : input.type === 'unavailable' ? (
                      tr('素材已变化或不可用')
                    ) : (
                      <>
                        {input.relative_path}
                        <br />
                        <code>{input.asset_id}</code>
                      </>
                    )}
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      )}
    </>
  );
}

// 解析逗号分隔的标签并去重，供单条与批量标签编辑共用。
function parseTags(text: string) {
  return Array.from(
    new Set(
      text
        .split(/[,，]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

export function Library({ onUse }: { onUse: (item: Item, revision: string) => void }) {
  const [view, setView] = usePreference('media-console-library-view', views, 'flow');
  const [privacy, setPrivacy] = usePreference('media-console-library-blur', ['on', 'off'] as const, 'off');
  const drafts = useRef(new Map<string, string>());
  const detailBody = useRef<HTMLDivElement>(null);
  const infoPane = useRef<HTMLDivElement>(null);
  const [large, setLarge] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();
  const [items, setItems] = useState<Item[]>([]);
  const [total, setTotal] = useState(0);
  const [allTotal, setAllTotal] = useState(0);
  const [allTags, setAllTags] = useState<string[]>([]);
  const [tag, setTag] = useState('');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [sort, setSort] = useState('newest');
  const [reloadTick, setReloadTick] = useState(0);
  const [directoryChanged, setDirectoryChanged] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState<'initial' | 'refresh' | 'more' | 'idle'>('initial');
  const [nextPage, setNextPage] = useState<{ offset: number; cursor?: string | null }>();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchDraft, setBatchDraft] = useState('');
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [batchNotice, setBatchNotice] = useState('');
  const [selected, setSelected] = useState<Item>();
  const [preview, setPreview] = useState('');
  const [imageRevision, setImageRevision] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [tagDraft, setTagDraft] = useState('');
  const [tagBusy, setTagBusy] = useState(false);
  const [tagError, setTagError] = useState('');
  const [tagNotice, setTagNotice] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const tagSession = useRef(0);
  const tagRevision = useRef(0);
  const pages = useRef<AbortController | null>(null);
  // 首屏和后续页共享当前筛选的取消信号。去重不会改变服务端给出的下一页位置。
  const loadPage = useCallback(
    async (offset: number, signal: AbortSignal, cursor?: string | null) => {
      if (signal.aborted) return;
      const params = new URLSearchParams({
        sort,
        offset: String(offset),
        limit: String(GALLERY_PAGE_SIZE),
      });
      if (cursor) params.set('cursor', cursor);
      if (query.trim()) params.set('query', query.trim());
      if (kind) params.set('kind', kind);
      if (tag) params.set('tag', tag);
      setError('');
      if (offset) setLoading('more');
      try {
        const response = await request(`/api/files?${params}`, { signal });
        const data = (await response.json()) as FilesResponse;
        if (signal.aborted) return;
        // 前面的项目数变化时仍按游标续读。由用户决定何时刷新，避免清空跨页选择。
        if (cursor && (data.next_offset ?? data.total) - data.items.length !== offset)
          setDirectoryChanged(true);
        setItems((current) => {
          if (!offset) return data.items;
          const seen = new Set(current.map((item) => item.asset_id));
          return [...current, ...data.items.filter((item) => !seen.has(item.asset_id))];
        });
        setTotal(data.total);
        setAllTotal(data.all_total);
        setAllTags(data.tags);
        setNextPage(
          data.next_offset === null ? undefined : { offset: data.next_offset, cursor: data.next_cursor },
        );
      } catch (e) {
        if (signal.aborted) return;
        // 首屏失败时旧结果属于上次筛选。后续页失败只需重试该页，保留当前选择。
        if (!offset) {
          setItems([]);
          setTotal(0);
          setNextPage(undefined);
        }
        setError((e as Error).message);
      } finally {
        if (!signal.aborted) setLoading('idle');
      }
    },
    [query, kind, tag, sort],
  );
  // 筛选变更后在绘制前取消旧请求、清空选择并标记刷新，防止旧列表被当成新结果。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 保存标签后重新读取目录。
  useLayoutEffect(() => {
    const controller = new AbortController();
    pages.current = controller;
    setError('');
    setDirectoryChanged(false);
    setNextPage(undefined);
    setSelectedIds(new Set());
    setLoading((current) => (current === 'initial' ? current : 'refresh'));
    const timer = window.setTimeout(() => void loadPage(0, controller.signal), query.trim() ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [loadPage, query, reloadTick]);
  const refreshing = loading === 'refresh';
  const canSaveTags = !batchBusy && !tagBusy && loading === 'idle';
  const retryPage = () => {
    if (nextPage && pages.current) void loadPage(nextPage.offset, pages.current.signal, nextPage.cursor);
    else setReloadTick((n) => n + 1);
  };
  const needle = query.trim().toLowerCase();
  const filtered = refreshing
    ? items.filter(
        (item) =>
          (!tag || item.tags?.includes(tag)) &&
          (!kind || item.kind === kind) &&
          (!needle || item.name.toLowerCase().includes(needle)),
      )
    : items;
  const tags = tag && !allTags.includes(tag) ? [tag, ...allTags] : allTags;
  const filtersActive = !!query.trim() || !!kind || !!tag;
  const selectable = filtered.slice(0, MAX_TAG_BATCH);
  const toggleSelect = (assetId: string) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(assetId)) next.delete(assetId);
      else if (next.size < MAX_TAG_BATCH) next.add(assetId);
      return next;
    });
  // 编辑标签不改变文件排序。保留已加载的页、焦点和选择，仅在结果不再匹配时重新查询。
  function updateTags(changes: TagChange[], listing: AbortController | null) {
    const revision = ++tagRevision.current;
    const updated = new Map(changes.map(({ asset_id, tags }) => [asset_id, tags]));
    const patch = (item: Item) => {
      const labels = updated.get(item.asset_id);
      return labels ? { ...item, tags: labels } : item;
    };
    setSelected((item) => item && patch(item));
    if (listing !== pages.current || (tag && changes.some((item) => !item.tags.includes(tag)))) {
      setReloadTick((n) => n + 1);
      return;
    }
    setItems((current) => current.map(patch));
    const names = new Set(allTags);
    const removed = new Set<string>();
    for (const item of items) {
      const replacement = updated.get(item.asset_id);
      if (!replacement) continue;
      for (const label of item.tags ?? []) {
        if (!replacement.includes(label)) removed.add(label);
      }
    }
    for (const change of changes) {
      for (const label of change.tags) names.add(label);
    }
    if (removed.size && items.length === allTotal) {
      for (const item of items) {
        for (const label of updated.get(item.asset_id) ?? item.tags ?? []) removed.delete(label);
      }
      for (const label of removed) names.delete(label);
    } else if (removed.size && listing) {
      // 未加载的素材仍可能使用旧标签。只读取全局标签，不替换现有分页。
      const { signal } = listing;
      void request('/api/files?sort=name&limit=1', { signal })
        .then((r) => r.json())
        .then((data: FilesResponse) => {
          if (!signal.aborted && revision === tagRevision.current) setAllTags(data.tags);
        })
        .catch(() => {
          // 写入已成功，下次读取素材时会再次同步标签。
        });
    }
    setAllTags([...names].sort());
  }
  // 服务端先逐项核验素材，再一次提交所有标签。
  const applyBatch = async (tags: string[]) => {
    const listing = pages.current;
    setBatchBusy(true);
    setBatchError('');
    setBatchNotice('');
    try {
      const r = await request('/api/tags/batch', {
        method: 'POST',
        timeoutMs: 120_000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset_ids: [...selectedIds], tags }),
      });
      const data = (await r.json()) as { items: TagChange[] };
      updateTags(data.items, listing);
      setBatchNotice(
        tags.length
          ? tr('已更新 {} 项素材标签。', data.items.length)
          : tr('已清除 {} 项素材标签。', data.items.length),
      );
      setBatchDraft('');
      setSelectedIds(new Set());
    } catch (e) {
      setBatchError((e as Error).message);
    } finally {
      setBatchBusy(false);
    }
  };
  // 保存单条标签：支持逗号或中文逗号分隔，去重后交给本地标签接口校验。
  const saveTags = async (assetId: string) => {
    const session = tagSession.current;
    const listing = pages.current;
    const tags = parseTags(tagDraft);
    setTagBusy(true);
    setTagError('');
    setTagNotice('');
    try {
      const r = await request('/api/tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset_id: assetId, tags }),
      });
      const saved = (await r.json()) as TagChange;
      updateTags([saved], listing);
      if (session === tagSession.current) {
        drafts.current.delete(assetId);
        setTagDraft(saved.tags.join(', '));
        setTagNotice(tr('标签已保存。'));
      }
    } catch (e) {
      if (session === tagSession.current) setTagError((e as Error).message);
    } finally {
      setTagBusy(false);
    }
  };
  function openItem(item: Item) {
    // 切到首尾项时原按钮会被禁用。先将焦点留在弹窗里，方向键才可以反向切换。
    if (dialog.current?.open && (item === filtered[0] || item === filtered.at(-1))) {
      dialog.current.focus({ preventScroll: true });
    }
    tagSession.current++;
    setPreview('');
    setDimensions(undefined);
    setLarge(false);
    setImageRevision('');
    setPreviewError('');
    setTagDraft(drafts.current.get(item.asset_id) ?? item.tags?.join(', ') ?? '');
    setTagError('');
    setTagNotice('');
    setSelected(item);
    detailBody.current?.scrollTo(0, 0);
    infoPane.current?.scrollTo(0, 0);
  }
  const current = selected ? filtered.findIndex((item) => item.asset_id === selected.asset_id) : -1;
  const previous = current > 0 ? filtered[current - 1] : undefined;
  const next = current >= 0 ? filtered[current + 1] : undefined;
  const previewKind = selected?.kind;
  const previewName = selected?.name;
  const failedPreview = () => {
    setPreview('');
    setPreviewError(tr('无法预览。可从下方路径打开原文件。'));
  };
  useEffect(() => {
    if (!previewKind || !previewName) return;
    if (!dialog.current?.open) dialog.current?.showModal();
    const controller = new AbortController();
    const { signal } = controller;
    const endpoint = `/api/preview/${previewKind}/${encodeURIComponent(previewName)}`;
    let objectUrl = '';
    let playback = '';
    const revoke = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (playback) void request(playback, { method: 'DELETE', keepalive: true }).catch(() => {});
    };
    async function load() {
      if (previewKind === 'image') {
        const response = await request(`${endpoint}?view=full`, { signal, timeoutMs: 60_000 });
        const blob = await response.blob();
        if (signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setImageRevision(response.headers.get('X-Image-Revision') ?? '');
        setPreview(objectUrl);
        return;
      }
      // 只向播放器提供本机的短期地址。若对话框在创建期间已关闭，取得地址后立即撤销。
      const response = await request(endpoint, { method: 'POST' });
      const { url } = await response.json();
      if (typeof url !== 'string' || !/^\/api\/play\/[a-f0-9]{32}$/.test(url)) throw new Error();
      playback = url;
      if (signal.aborted) revoke();
      else setPreview(playback);
    }
    void load().catch(() => {
      if (!signal.aborted) setPreviewError(tr('无法预览。可从下方路径打开原文件。'));
    });
    return () => {
      controller.abort();
      revoke();
    };
  }, [previewKind, previewName]);
  const available = allTotal > 0 || filtersActive || refreshing || !!error;
  const count =
    loading === 'initial' || (error && !items.length)
      ? ''
      : nextPage && filtered.length < total && !refreshing
        ? tr('已加载 {} / {} 项', filtered.length, total)
        : tr('{} 项', filtered.length);
  return (
    <>
      <div className="library-list" aria-busy={loading !== 'idle'}>
        <LibraryToolbar
          view={view}
          setView={setView}
          blur={privacy === 'on'}
          toggleBlur={() => setPrivacy(privacy === 'on' ? 'off' : 'on')}
          query={query}
          setQuery={setQuery}
          kind={kind}
          setKind={setKind}
          tag={tag}
          setTag={setTag}
          tags={tags}
          sort={sort}
          setSort={setSort}
          count={count}
          available={available}
          disabled={batchBusy}
        >
          {available && (
            <label className="check-label">
              <input
                type="checkbox"
                disabled={batchBusy || refreshing || !selectable.length}
                ref={(input) => {
                  if (input) input.indeterminate = selectedIds.size > 0 && !input.checked;
                }}
                checked={
                  selectable.length > 0 && selectable.every((item) => selectedIds.has(item.asset_id))
                }
                onChange={(e) =>
                  setSelectedIds(
                    e.target.checked ? new Set(selectable.map((item) => item.asset_id)) : new Set(),
                  )
                }
              />
              {filtered.length > MAX_TAG_BATCH ? tr('选择前 {} 项', MAX_TAG_BATCH) : tr('全选')}
            </label>
          )}
        </LibraryToolbar>
        {directoryChanged && (
          <p role="status" className="notice">
            {tr('已加载的素材有变化。刷新列表会清空当前选择。')}{' '}
            <button
              type="button"
              className="secondary"
              disabled={batchBusy || loading !== 'idle'}
              onClick={() => setReloadTick((n) => n + 1)}
            >
              {tr('刷新素材列表')}
            </button>
          </p>
        )}
        {error && (
          <p role="alert" className="notice error">
            {error}{' '}
            <button type="button" className="secondary" onClick={retryPage}>
              {tr('刷新')}
            </button>
          </p>
        )}
        {loading === 'initial' ? (
          <div role="status" className="asset-skeleton">
            <span className="sr-only">{tr('正在读取素材…')}</span>
            <i />
            <i />
            <i />
            <i />
            <i />
          </div>
        ) : available ? (
          <>
            <div className={selectedIds.size ? 'batch-tags' : 'batch-tags batch-idle'}>
              <span className={selectedIds.size || filtersActive ? 'count' : 'sr-only'} aria-live="polite">
                {tr('已选择 {} 项', selectedIds.size)}
              </span>
              {filtersActive && (
                <button
                  type="button"
                  className="reset-filters"
                  disabled={batchBusy}
                  onClick={() => {
                    setQuery('');
                    setKind('');
                    setTag('');
                  }}
                >
                  <X size={14} />
                  {tr('清除筛选')}
                </button>
              )}
              {selectedIds.size > 0 && (
                <>
                  {filtered.length > MAX_TAG_BATCH && (
                    <span className="field-help">{tr('每次最多选择 {} 项。', MAX_TAG_BATCH)}</span>
                  )}
                  <label className="field">
                    <span>{tr('批量标签')}</span>
                    <input
                      value={batchDraft}
                      disabled={batchBusy}
                      placeholder={tr('用逗号分隔，最多 16 个')}
                      onChange={(e) => setBatchDraft(e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="primary"
                    disabled={!canSaveTags || !parseTags(batchDraft).length}
                    onClick={() => void applyBatch(parseTags(batchDraft))}
                  >
                    {tr('应用标签')}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={!canSaveTags}
                    onClick={() => void applyBatch([])}
                  >
                    {tr('清除所选标签')}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={batchBusy}
                    onClick={() => setSelectedIds(new Set())}
                  >
                    {tr('取消选择')}
                  </button>
                </>
              )}
              {batchError && (
                <p className="notice error" role="alert">
                  {batchError}
                </p>
              )}
              {batchNotice && (
                <p className="notice" role="status">
                  {batchNotice}
                </p>
              )}
            </div>
            {filtered.length ? (
              <div className={view === 'list' ? 'asset-rows' : `asset-gallery ${view}`}>
                {view === 'list' && <AssetListHeader />}
                {filtered.map((item) => (
                  <AssetTile
                    key={`${item.asset_id}|${item.modified}|${item.bytes}`}
                    item={item}
                    view={view}
                    blur={privacy === 'on'}
                    checked={selectedIds.has(item.asset_id)}
                    disabled={
                      batchBusy ||
                      refreshing ||
                      (selectedIds.size >= MAX_TAG_BATCH && !selectedIds.has(item.asset_id))
                    }
                    onToggle={() => toggleSelect(item.asset_id)}
                    onOpen={() => openItem(item)}
                  />
                ))}
              </div>
            ) : error ? null : (
              <Empty>{tr('没有符合筛选条件的素材。')}</Empty>
            )}
            {nextPage && (
              <div className="library-more">
                <button
                  type="button"
                  className="secondary"
                  disabled={loading !== 'idle' || tagBusy || batchBusy}
                  onClick={retryPage}
                >
                  {loading === 'more' ? tr('加载中…') : tr('加载更多')}
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="library-empty">
            <Images size={34} />
            <p>{tr('暂无素材。生成文件会按媒体类型保存在配置的输出目录。')}</p>
          </div>
        )}
      </div>
      <dialog
        ref={dialog}
        onKeyDown={(e) => {
          if (
            large ||
            tagBusy ||
            e.altKey ||
            e.ctrlKey ||
            e.metaKey ||
            e.shiftKey ||
            !(e.target instanceof HTMLElement) ||
            e.target.closest('input,textarea,select,audio,video,[contenteditable]')
          )
            return;
          const target = e.key === 'ArrowLeft' ? previous : e.key === 'ArrowRight' ? next : undefined;
          if (target) {
            e.preventDefault();
            openItem(target);
          }
        }}
        onClose={() => {
          tagSession.current++;
          drafts.current.clear();
          setSelected(undefined);
          setPreview('');
        }}
        aria-label={selected?.name}
        className={
          previewKind === 'image' ? 'preview-dialog image-details' : 'preview-dialog media-details'
        }
      >
        {selected && (
          <>
            <div className="dialog-title">
              <h2 title={selected.name}>{selected.name}</h2>
              {current >= 0 && filtered.length > 1 && (
                <div className="detail-paging">
                  <button
                    type="button"
                    aria-label={tr('上一项')}
                    title={`${tr('上一项')} (←)`}
                    disabled={!previous || tagBusy}
                    onClick={() => previous && openItem(previous)}
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <span aria-live="polite">
                    {current + 1} / {filtered.length}
                  </span>
                  <button
                    type="button"
                    aria-label={tr('下一项')}
                    title={`${tr('下一项')} (→)`}
                    disabled={!next || tagBusy}
                    onClick={() => next && openItem(next)}
                  >
                    <ChevronRight size={18} />
                  </button>
                </div>
              )}
              {selected.kind === 'image' && preview && (
                <a
                  className="icon-btn"
                  href={preview}
                  download={selected.name}
                  aria-label={tr('下载原图')}
                  title={tr('下载原图')}
                >
                  <Download size={17} />
                </a>
              )}
              <button
                className="icon-btn"
                type="button"
                aria-label={tr('关闭预览')}
                onClick={() => dialog.current?.close()}
              >
                <X size={20} />
              </button>
            </div>
            <div className="asset-detail-body" ref={detailBody}>
              <div className="asset-stage">
                {preview ? (
                  selected.kind === 'image' ? (
                    <button
                      type="button"
                      className="detail-open"
                      aria-label={tr('查看大图')}
                      disabled={!dimensions}
                      onClick={() => setLarge(true)}
                    >
                      <img
                        src={preview}
                        alt={selected.name}
                        onLoad={(e) =>
                          setDimensions({
                            width: e.currentTarget.naturalWidth,
                            height: e.currentTarget.naturalHeight,
                          })
                        }
                        onError={failedPreview}
                      />
                      <span>
                        <Maximize2 size={15} />
                        {tr('查看大图')}
                      </span>
                    </button>
                  ) : selected.kind === 'video' ? (
                    // biome-ignore lint/a11y/useMediaCaption: Locally generated assets may have no caption track.
                    <video src={preview} controls preload="metadata" onError={failedPreview} />
                  ) : (
                    // biome-ignore lint/a11y/useMediaCaption: Raw local audio need not have captions.
                    <audio src={preview} controls preload="metadata" onError={failedPreview} />
                  )
                ) : (
                  <p role="status">{previewError || tr('正在加载预览…')}</p>
                )}
              </div>
              <div className="asset-info" ref={infoPane}>
                {selected.kind === 'image' && (
                  <dl className="asset-facts">
                    <div>
                      <dt>{tr('图片尺寸')}</dt>
                      <dd>{dimensions ? `${dimensions.width} × ${dimensions.height}` : '—'}</dd>
                    </div>
                    <div>
                      <dt>{tr('文件格式')}</dt>
                      <dd>{selected.name.split('.').pop()?.toUpperCase()}</dd>
                    </div>
                    <div>
                      <dt>{tr('文件大小')}</dt>
                      <dd>{fileSize(selected.bytes)}</dd>
                    </div>
                    <div>
                      <dt>{tr('修改时间')}</dt>
                      <dd>{time.format(selected.modified)}</dd>
                    </div>
                  </dl>
                )}
                <AssetSource
                  key={selected.asset_id}
                  id={selected.asset_id}
                  image={selected.kind === 'image'}
                />
                <p className="config-path">
                  <code>{selected.path}</code>
                </p>
                <div className="tag-editor">
                  <label className="field">
                    <span>{tr('素材标签')}</span>
                    <input
                      value={tagDraft}
                      disabled={tagBusy || batchBusy}
                      placeholder={tr('用逗号分隔，最多 16 个')}
                      onChange={(e) => {
                        drafts.current.set(selected.asset_id, e.target.value);
                        setTagDraft(e.target.value);
                        setTagNotice('');
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="secondary"
                    disabled={!canSaveTags}
                    onClick={() => saveTags(selected.asset_id)}
                  >
                    {tagBusy ? tr('保存中…') : tr('保存标签')}
                  </button>
                  {tagError && (
                    <p className="notice error" role="alert">
                      {tagError}
                    </p>
                  )}
                  {tagNotice && (
                    <p className="notice" role="status">
                      {tagNotice}
                    </p>
                  )}
                </div>
                {selected.kind === 'image' && preview && imageRevision && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => {
                      dialog.current?.close();
                      onUse(selected, imageRevision);
                    }}
                  >
                    <Images size={16} /> {tr('用于接口测试')}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </dialog>
      {large && preview && selected && dimensions && (
        <ImageViewer name={selected.name} src={preview} {...dimensions} onClose={() => setLarge(false)} />
      )}
    </>
  );
}
