import { Image, Images, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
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
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [kind, setKind] = useState('');
  const [sort, setSort] = useState('newest');
  const [reloadTick, setReloadTick] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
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
  // 输入停顿后再请求服务端，避免逐字触发素材查询；当前列表仍即时做客户端过滤。
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  // 服务端筛选、排序与分页：参数变化或刷新标记变化时重新加载第一页。
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick 用于标签保存后强制重新拉取。
  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams({ sort, offset: '0', limit: '120' });
    if (debouncedQuery.trim()) params.set('query', debouncedQuery.trim());
    if (kind) params.set('kind', kind);
    if (tag) params.set('tag', tag);
    setError('');
    void request(`/api/files?${params}`, { signal: abort.signal })
      .then((r) => r.json())
      .then((data: FilesResponse) => {
        if (abort.signal.aborted) return;
        setItems(data.items);
        setTotal(data.total);
        setAllTotal(data.all_total);
        setAllTags(data.tags ?? []);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [debouncedQuery, kind, tag, sort, reloadTick]);
  // 加载下一页并去重追加，服务端参数与首屏保持一致。
  const loadMore = async () => {
    const params = new URLSearchParams({ sort, offset: String(items.length), limit: '120' });
    if (debouncedQuery.trim()) params.set('query', debouncedQuery.trim());
    if (kind) params.set('kind', kind);
    if (tag) params.set('tag', tag);
    setLoadingMore(true);
    setError('');
    try {
      const r = await request(`/api/files?${params}`);
      const data = (await r.json()) as FilesResponse;
      setItems((current) => {
        const seen = new Set(current.map((item) => item.asset_id));
        return [...current, ...data.items.filter((item) => !seen.has(item.asset_id))];
      });
      setTotal(data.total);
      setAllTotal(data.all_total);
      setAllTags(data.tags ?? []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };
  // 客户端即时过滤与排序，等待服务端结果期间也能快速缩小当前列表。
  const needle = query.trim().toLowerCase();
  const filtered = items
    .filter(
      (item) =>
        (!tag || item.tags?.includes(tag)) &&
        (!kind || item.kind === kind) &&
        (!needle || item.name.toLowerCase().includes(needle)),
    )
    .sort((a, b) =>
      sort === 'largest'
        ? b.bytes - a.bytes
        : sort === 'name'
          ? a.name.localeCompare(b.name)
          : b.modified - a.modified,
    );
  const filtersActive = !!query.trim() || !!kind || !!tag;
  const toggleSelect = (assetId: string) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  // 批量应用或清除标签：服务端逐项校验素材后返回更新结果，随后刷新列表。
  const applyBatch = async (tags: string[]) => {
    setBatchBusy(true);
    setBatchError('');
    setBatchNotice('');
    try {
      const r = await request('/api/tags/batch', {
        method: 'POST',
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
      setSelected((current) => (current ? { ...current, tags: saved.tags } : current));
      setAllTags((current) => [...new Set([...current, ...saved.tags])].sort());
      setTagDraft(saved.tags.join(', '));
      setTagNotice(tr('标签已保存。'));
      setReloadTick((n) => n + 1);
    } catch (e) {
      setTagError((e as Error).message);
    } finally {
      setTagBusy(false);
    }
  };
  useEffect(() => {
    if (!selected) return;
    if (!dialog.current?.open) dialog.current?.showModal();
    const abort = new AbortController();
    let objectUrl = '';
    void request(`/api/preview/${selected.kind}/${encodeURIComponent(selected.name)}`, {
      signal: abort.signal,
      // 音视频预览最大 96 MiB，放宽读取超时。
      timeoutMs: 60_000,
    })
      .then((r) => {
        if (!abort.signal.aborted) setImageRevision(r.headers.get('X-Image-Revision') ?? '');
        return r.blob();
      })
      .then((blob) => {
        if (!abort.signal.aborted) {
          objectUrl = URL.createObjectURL(blob);
          setPreview(objectUrl);
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setPreviewError(tr('无法预览。可从下方路径打开原文件。'));
      });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [selected]);
  return (
    <>
      <Heading overline="WORKSPACE / LIBRARY" title={tr('项目素材')}>
        {tr('查看当前工作区的素材，支持筛选、排序与分批加载。预览从本机读取，不会重新访问供应商。')}
      </Heading>
      {busy ? (
        <Empty>{tr('正在读取素材…')}</Empty>
      ) : error ? (
        <p role="alert" className="notice error">
          {error}
        </p>
      ) : allTotal > 0 || filtersActive ? (
        <div className="library-list">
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
            {allTags.length > 0 && (
              <label className="field">
                <span>{tr('素材标签')}</span>
                <select value={tag} aria-label={tr('素材标签')} onChange={(e) => setTag(e.target.value)}>
                  <option value="">{tr('全部标签')}</option>
                  {allTags.map((label) => (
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
              {tr('{} 项', filtered.length)}
            </span>
          </div>
          <div className="batch-tags">
            <label className="check-label">
              <input
                type="checkbox"
                checked={filtered.length > 0 && filtered.every((item) => selectedIds.has(item.asset_id))}
                onChange={(e) =>
                  setSelectedIds(
                    e.target.checked ? new Set(filtered.map((item) => item.asset_id)) : new Set(),
                  )
                }
              />
              {tr('全选')}
            </label>
            <span className="count">{tr('已选择 {} 项', selectedIds.size)}</span>
            <label className="field">
              <span>{tr('批量标签')}</span>
              <input
                value={batchDraft}
                placeholder={tr('用逗号分隔，最多 16 个')}
                onChange={(e) => setBatchDraft(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="secondary"
              disabled={batchBusy || !selectedIds.size || !batchDraft.trim()}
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
                    onChange={() => toggleSelect(item.asset_id)}
                  />
                  <button
                    type="button"
                    className="asset-row"
                    onClick={() => {
                      setPreview('');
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
          ) : (
            <Empty>{tr('没有符合筛选条件的素材。')}</Empty>
          )}
          {items.length < total && (
            <div className="library-more">
              <button
                type="button"
                className="secondary"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? tr('加载中…') : tr('加载更多')}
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
                <video src={preview} controls />
              ) : (
                // biome-ignore lint/a11y/useMediaCaption: Raw local audio need not have captions.
                <audio src={preview} controls />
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
