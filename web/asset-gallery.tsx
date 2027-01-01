import { Eye, EyeOff, Image, ImageOff, Maximize2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { request } from './api.js';
import { tr } from './i18n.js';
import type { View } from './library-toolbar.js';
import { bands, type Kind, time } from './ui.js';

export type Item = {
  asset_id: string;
  tags?: string[];
  kind: Kind;
  name: string;
  path: string;
  bytes: number;
  modified: number;
};

export function fileSize(bytes: number) {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

// 每次最多解码四张缩略图，未进入视口附近的素材只显示占位。
const pending = new Set<() => void>();
let active = 0;
function schedule() {
  for (const start of pending) {
    if (active >= 4) break;
    pending.delete(start);
    start();
  }
}

function Thumbnail({ name, blur, compact }: { name: string; blur: boolean; compact: boolean }) {
  const slot = useRef<HTMLSpanElement>(null);
  const [thumb, setThumb] = useState<{ src: string; width: number; height: number }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = slot.current;
    if (!element) return;
    const controller = new AbortController();
    let blobUrl = '';
    const load = () => {
      observer?.disconnect();
      active++;
      void request(`/api/preview/image/${encodeURIComponent(name)}?view=thumbnail`, {
        signal: controller.signal,
        timeoutMs: 60000,
      })
        .then(async (response) => {
          const blob = await response.blob();
          if (controller.signal.aborted) return;
          blobUrl = URL.createObjectURL(blob);
          setThumb({
            src: blobUrl,
            width: Number(response.headers.get('X-Image-Width')),
            height: Number(response.headers.get('X-Image-Height')),
          });
        })
        .catch(() => {
          if (!controller.signal.aborted) setFailed(true);
        })
        .finally(() => {
          active--;
          schedule();
        });
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(
            (entries) => {
              // 快速滚动时移除尚未开始的离屏请求，优先显示当前视口中的图片。
              if (controller.signal.aborted || !entries.at(-1)?.isIntersecting) {
                pending.delete(load);
                return;
              }
              pending.add(load);
              schedule();
            },
            { rootMargin: '360px 0px' },
          );
    if (observer) observer.observe(element);
    else {
      pending.add(load);
      schedule();
    }
    return () => {
      observer?.disconnect();
      pending.delete(load);
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [name]);
  return (
    <span ref={slot} className={blur ? 'asset-thumb concealed' : 'asset-thumb'}>
      {failed ? (
        <span className="thumb-placeholder">
          <ImageOff size={24} />
          {!compact && tr('缩略图不可用')}
        </span>
      ) : thumb ? (
        <img {...thumb} alt="" decoding="async" onError={() => setFailed(true)} />
      ) : (
        <span className="thumb-placeholder">
          <Image size={24} />
        </span>
      )}
      {blur && !failed && (
        <span className="blur-cover">
          <EyeOff size={22} />
          {!compact && tr('点击显示')}
        </span>
      )}
      {!compact && !blur && (
        <span className="thumb-expand">
          {thumb && !failed && `${thumb.width} × ${thumb.height}`}
          <Maximize2 size={15} />
        </span>
      )}
    </span>
  );
}

export function AssetListHeader() {
  return (
    <div className="asset-columns" aria-hidden="true">
      <span>{tr('文件名')}</span>
      <span>{tr('文件格式')}</span>
      <span>{tr('文件大小')}</span>
      <span>{tr('修改时间')}</span>
      <span>{tr('操作')}</span>
    </div>
  );
}

export function AssetTile({
  item,
  view,
  blur,
  checked,
  disabled,
  onToggle,
  onOpen,
}: {
  item: Item;
  view: View;
  blur: boolean;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  onOpen: () => void;
}) {
  const gallery = view !== 'list';
  const [revealed, setRevealed] = useState(false);
  const concealed = item.kind === 'image' && blur && !revealed;
  const action = concealed ? tr('显示图片 {}', item.name) : tr('预览 {}', item.name);
  // 只在当前素材上临时解除模糊。再次开启保护时，所有缩略图都恢复遮挡。
  useEffect(() => {
    if (!blur) setRevealed(false);
  }, [blur]);
  const card = useRef<HTMLButtonElement>(null);
  const band = bands.find((b) => b.key === item.kind);
  const Icon = band?.icon ?? Image;
  // 让每张卡片按真实高度占用网格行，保持筛选顺序与键盘顺序，追加分页时不重排旧列。
  useLayoutEffect(() => {
    const button = card.current;
    const wrapper = button?.parentElement;
    if (view !== 'flow' || !button || !wrapper || typeof ResizeObserver === 'undefined') return;
    // 直接使用浏览器本轮测量的尺寸，避免每设置一个行跨度就强制重新布局整页。
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.borderBoxSize[0]?.blockSize ?? button.offsetHeight;
      if (height) wrapper.style.gridRowEnd = `span ${Math.ceil((height + 14) / 4)}`;
    });
    observer.observe(button);
    return () => {
      observer.disconnect();
      wrapper.style.gridRowEnd = '';
    };
  }, [view]);
  return (
    <div className={`asset-item${checked ? ' is-selected' : ''}`}>
      <input
        type="checkbox"
        className="asset-select"
        aria-label={tr('选择 {}', item.name)}
        checked={checked}
        disabled={disabled}
        onChange={onToggle}
      />
      <button
        type="button"
        className="asset-row"
        onClick={concealed ? () => setRevealed(true) : onOpen}
        ref={card}
        title={action}
        aria-label={action}
        aria-haspopup={concealed ? undefined : 'dialog'}
      >
        {item.kind === 'image' ? (
          <Thumbnail name={item.name} blur={concealed} compact={!gallery} />
        ) : (
          <span className={`kind-icon ${item.kind}`}>
            <Icon size={gallery ? 32 : 19} />
            {gallery && band?.label}
          </span>
        )}
        <span className="asset-caption">
          <span className="asset-name">
            <strong>{item.name}</strong>
            {!!item.tags?.length && <small className="model-tags">{item.tags.join(' · ')}</small>}
          </span>
          <small className="asset-meta">
            <span className="asset-format">{item.name.split('.').pop()?.toUpperCase()}</span>
            <time dateTime={new Date(item.modified).toISOString()}>{time.format(item.modified)}</time>
            <span className="asset-size">{fileSize(item.bytes)}</span>
          </small>
        </span>
        {!gallery && (
          <span className="asset-action">
            {concealed ? <Eye size={15} /> : <Maximize2 size={14} />}
            {concealed ? tr('显示') : tr('预览')}
          </span>
        )}
      </button>
    </div>
  );
}
