import { Image, Images, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GALLERY_PAGE_SIZE, MAX_TAG_BATCH } from '../src/core/limits.js';
import { request } from './api.js';
import { tr } from './i18n.js';
import { bands, Empty, Heading, type Kind, labels, time } from './ui.js';

type Item = {
  asset_id: string;
  tags?: string[];
  kind: Kind;
  name: string;
  path: string;
  bytes: number;
  modified: number;
};

type FilesResponse = {
  items: Item[];
  total: number;
  all_total: number;
  next_offset: number | null;
  next_cursor?: string | null;
  tags: string[];
};

function AssetSource({ id }: { id: string }) {
  const [info, setInfo] = useState<{
    status: string;
    model?: string;
    profile?: string;
    capability?: string;
    history_id?: string;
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
  if (info.status !== 'known') return <p>{tr('来源未知')}</p>;
  return (
    <section className="asset-source" aria-label={tr('生成来源')}>
      <strong>{tr('生成来源')}</strong>
      <p>
        {info.profile} · {labels[info.capability ?? '']} · {info.model || tr('默认模型')}
      </p>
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
  // 服务端先逐项核验素材，再一次提交所有标签。
  const applyBatch = async (tags: string[]) => {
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
      const data = (await r.json()) as { items: { asset_id: string; tags: string[] }[] };
      const updated = new Map(data.items.map((item) => [item.asset_id, item.tags]));
      setItems((current) =>
        current.map((item) =>
          updated.has(item.asset_id) ? { ...item, tags: updated.get(item.asset_id) ?? [] } : item,
        ),
      );
      setSelected((current) =>
        current && updated.has(current.asset_id)
          ? { ...current, tags: updated.get(current.asset_id) ?? [] }
          : current,
      );
      setAllTags((current) => [...new Set([...current, ...tags])].sort());
      setBatchNotice(
        tags.length
          ? tr('已更新 {} 项素材标签。', data.items.length)
          : tr('已清除 {} 项素材标签。', data.items.length),
      );
      setBatchDraft('');
      setSelectedIds(new Set());
      setReloadTick((n) => n + 1);
    } catch (e) {
      setBatchError((e as Error).message);
    } finally {
      setBatchBusy(false);
    }
  };
  // 保存单条标签：支持逗号或中文逗号分隔，去重后交给本地标签接口校验。
  const saveTags = async (assetId: string) => {
    const session = tagSession.current;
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
      const saved = (await r.json()) as { tags: string[] };
      setItems((current) =>
        current.map((item) => (item.asset_id === assetId ? { ...item, tags: saved.tags } : item)),
      );
      setSelected((current) =>
        current?.asset_id === assetId ? { ...current, tags: saved.tags } : current,
      );
      setAllTags((current) => [...new Set([...current, ...saved.tags])].sort());
      if (session === tagSession.current) {
        setTagDraft(saved.tags.join(', '));
        setTagNotice(tr('标签已保存。'));
      }
      setReloadTick((n) => n + 1);
    } catch (e) {
      if (session === tagSession.current) setTagError((e as Error).message);
    } finally {
      setTagBusy(false);
    }
  };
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
        const response = await request(endpoint, { signal, timeoutMs: 60_000 });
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
  return (
    <>
      <Heading overline="WORKSPACE / LIBRARY" title={tr('项目素材')}>
        {tr('查看当前工作区的素材，支持筛选、排序与分批加载。预览从本机读取，不会重新访问供应商。')}
      </Heading>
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
        <Empty>{tr('正在读取素材…')}</Empty>
      ) : allTotal > 0 || filtersActive || refreshing || error ? (
        <div className="library-list" aria-busy={loading !== 'idle'}>
          <div className="library-filters">
            <label className="field">
              <span>{tr('搜索素材')}</span>
              <input
                value={query}
                placeholder={tr('按文件名筛选')}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <label className="field">
              <span>{tr('素材类型')}</span>
              <select value={kind} aria-label={tr('素材类型')} onChange={(e) => setKind(e.target.value)}>
                <option value="">{tr('全部类型')}</option>
                {bands.map((band) => (
                  <option key={band.key} value={band.key}>
                    {band.label}
                  </option>
                ))}
              </select>
            </label>
            {tags.length > 0 && (
              <label className="field">
                <span>{tr('素材标签')}</span>
                <select value={tag} aria-label={tr('素材标签')} onChange={(e) => setTag(e.target.value)}>
                  <option value="">{tr('全部标签')}</option>
                  {tags.map((label) => (
                    <option key={label}>{label}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              <span>{tr('排序方式')}</span>
              <select value={sort} aria-label={tr('排序方式')} onChange={(e) => setSort(e.target.value)}>
                <option value="newest">{tr('最新优先')}</option>
                <option value="largest">{tr('文件最大')}</option>
                <option value="name">{tr('按文件名')}</option>
              </select>
            </label>
            <span className="count" aria-live="polite">
              {!refreshing && nextPage && filtered.length < total
                ? tr('已加载 {} / {} 项', filtered.length, total)
                : tr('{} 项', filtered.length)}
            </span>
          </div>
          <div className="batch-tags">
            <label className="check-label">
              <input
                type="checkbox"
                disabled={batchBusy || refreshing || !selectable.length}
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
            <span className="count">{tr('已选择 {} 项', selectedIds.size)}</span>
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
              className="secondary"
              disabled={batchBusy || !selectedIds.size || !parseTags(batchDraft).length}
              onClick={() => void applyBatch(parseTags(batchDraft))}
            >
              {tr('应用标签')}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={batchBusy || !selectedIds.size}
              onClick={() => void applyBatch([])}
            >
              {tr('清除所选标签')}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={batchBusy || !selectedIds.size}
              onClick={() => setSelectedIds(new Set())}
            >
              {tr('取消选择')}
            </button>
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
            filtered.map((item) => {
              const band = bands.find((b) => b.key === item.kind);
              const Icon = band?.icon ?? Image;
              return (
                <div className="asset-item" key={`${item.kind}|${item.name}`}>
                  <input
                    type="checkbox"
                    className="asset-select"
                    aria-label={tr('选择 {}', item.name)}
                    checked={selectedIds.has(item.asset_id)}
                    disabled={
                      batchBusy ||
                      refreshing ||
                      (selectedIds.size >= MAX_TAG_BATCH && !selectedIds.has(item.asset_id))
                    }
                    onChange={() => toggleSelect(item.asset_id)}
                  />
                  <button
                    type="button"
                    className="asset-row"
                    onClick={() => {
                      setPreview('');
                      setImageRevision('');
                      setPreviewError('');
                      setTagDraft(item.tags?.join(', ') ?? '');
                      setTagError('');
                      setTagNotice('');
                      setSelected(item);
                    }}
                  >
                    <span className={`kind-icon ${item.kind}`}>
                      <Icon size={19} />
                    </span>
                    <span>
                      <strong>{item.name}</strong>
                      {item.tags?.length ? (
                        <small className="model-tags">{item.tags.join(' · ')}</small>
                      ) : null}
                      <small>
                        {time.format(item.modified)} · {(item.bytes / 1024).toFixed(1)} KB
                      </small>
                    </span>
                    <span className="quiet">{tr('预览')}</span>
                  </button>
                </div>
              );
            })
          ) : error ? null : (
            <Empty>{tr('没有符合筛选条件的素材。')}</Empty>
          )}
          {nextPage && (
            <div className="library-more">
              <button type="button" className="secondary" disabled={loading !== 'idle'} onClick={retryPage}>
                {loading === 'more' ? tr('加载中…') : tr('加载更多')}
              </button>
            </div>
          )}
        </div>
      ) : (
        <Empty>{tr('暂无素材。生成文件会按媒体类型保存在配置的输出目录。')}</Empty>
      )}
      <dialog
        ref={dialog}
        onClose={() => {
          tagSession.current++;
          setSelected(undefined);
          setPreview('');
        }}
        className="preview-dialog"
      >
        {selected && (
          <>
            <div className="dialog-title">
              <h2>{selected.name}</h2>
              <button
                className="icon-btn"
                type="button"
                aria-label={tr('关闭预览')}
                onClick={() => dialog.current?.close()}
              >
                <X size={20} />
              </button>
            </div>
            {preview ? (
              selected.kind === 'image' ? (
                <img src={preview} alt={selected.name} />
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
            <p className="config-path">
              <code>{selected.path}</code>
            </p>
            <AssetSource key={selected.asset_id} id={selected.asset_id} />
            <div className="tag-editor">
              <label className="field">
                <span>{tr('素材标签')}</span>
                <input
                  value={tagDraft}
                  disabled={tagBusy}
                  placeholder={tr('用逗号分隔，最多 16 个')}
                  onChange={(e) => setTagDraft(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="secondary"
                disabled={tagBusy}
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
                className="secondary"
                onClick={() => {
                  dialog.current?.close();
                  onUse(selected, imageRevision);
                }}
              >
                <Images size={16} /> {tr('用于接口测试')}
              </button>
            )}
          </>
        )}
      </dialog>
    </>
  );
}
