import { Maximize, RotateCcw, RotateCw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { type PointerEvent, useLayoutEffect, useRef, useState } from 'react';
import { tr } from './i18n.js';

type Point = { x: number; y: number };
type View = Point & { zoom: number; turns: number };
const center = { x: 0, y: 0 };

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function ImageViewer({
  src,
  name,
  width,
  height,
  onClose,
}: {
  src: string;
  name: string;
  width: number;
  height: number;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLElement>(null);
  const points = useRef(new Map<number, Point>());
  const [view, setView] = useState<View>({ ...center, zoom: 0, turns: 0 });
  const [dragging, setDragging] = useState(false);

  function limits(turns: number) {
    const area = canvas.current;
    const w = turns % 2 ? height : width;
    const h = turns % 2 ? width : height;
    const availableW = area?.clientWidth ?? w;
    const availableH = area?.clientHeight ?? h;
    const fit = Math.min(availableW / w, availableH / h, 4);
    return { fit, w, h, availableW, availableH };
  }
  function constrain(next: View) {
    const { w, h, availableW, availableH } = limits(next.turns);
    const x = Math.max(0, (w * next.zoom - availableW) / 2);
    const y = Math.max(0, (h * next.zoom - availableH) / 2);
    return { ...next, x: Math.max(-x, Math.min(x, next.x)), y: Math.max(-y, Math.min(y, next.y)) };
  }
  function fitToWindow(turn = 0) {
    setView((current) => {
      const turns = current.turns + turn;
      return { ...center, turns, zoom: limits(turns).fit };
    });
  }
  // 以光标或双指中点为缩放中心，同时约束图片边缘，避免将整张图拖出视口。
  function zoomBy(factor: number, anchor = center, pan = center) {
    setView((current) => {
      const min = Math.min(0.1, limits(current.turns).fit);
      const zoom = Math.min(8, Math.max(min, current.zoom * factor));
      const ratio = zoom / (current.zoom || 1);
      return constrain({
        ...current,
        zoom,
        x: anchor.x + (current.x - anchor.x) * ratio + pan.x,
        y: anchor.y + (current.y - anchor.y) * ratio + pan.y,
      });
    });
  }
  function point(clientX: number, clientY: number) {
    const rect = canvas.current?.getBoundingClientRect();
    return rect
      ? { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 }
      : center;
  }
  function move(event: PointerEvent<HTMLElement>) {
    const current = points.current;
    const previous = current.get(event.pointerId);
    if (!previous) return;
    const next = point(event.clientX, event.clientY);
    current.set(event.pointerId, next);
    const other = [...current.values()].find((value) => value !== next);
    if (other) {
      const before = Math.max(1, distance(previous, other));
      zoomBy(
        distance(next, other) / before,
        { x: (previous.x + other.x) / 2, y: (previous.y + other.y) / 2 },
        { x: (next.x - previous.x) / 2, y: (next.y - previous.y) / 2 },
      );
    } else zoomBy(1, center, { x: next.x - previous.x, y: next.y - previous.y });
  }
  function release(event: PointerEvent<HTMLElement>) {
    points.current.delete(event.pointerId);
    if (!points.current.size) setDragging(false);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: 每次打开原图都挂载新实例，事件处理仅读取固定尺寸、ref 和函数式状态。
  useLayoutEffect(() => {
    const area = canvas.current;
    const popup = dialog.current;
    if (!area || !popup) return;
    if (!popup.open) popup.showModal();
    const resize = () => fitToWindow();
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomBy(Math.exp(-Math.sign(event.deltaY) * 0.16), point(event.clientX, event.clientY));
    };
    const shortcuts = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      switch (event.key) {
        case '+':
        case '=':
          zoomBy(1.25);
          break;
        case '-':
          zoomBy(0.8);
          break;
        case '0':
          fitToWindow();
          break;
        case '1':
          setView((v) => ({ ...v, ...center, zoom: 1 }));
          break;
        case 'r':
        case 'R':
          fitToWindow(event.shiftKey ? -1 : 1);
          break;
        case 'ArrowLeft':
          zoomBy(1, center, { x: 60, y: 0 });
          break;
        case 'ArrowRight':
          zoomBy(1, center, { x: -60, y: 0 });
          break;
        case 'ArrowUp':
          zoomBy(1, center, { x: 0, y: 60 });
          break;
        case 'ArrowDown':
          zoomBy(1, center, { x: 0, y: -60 });
          break;
        default:
          return;
      }
      event.preventDefault();
    };
    resize();
    window.addEventListener('resize', resize);
    area.addEventListener('wheel', wheel, { passive: false });
    popup.addEventListener('keydown', shortcuts);
    return () => {
      window.removeEventListener('resize', resize);
      area.removeEventListener('wheel', wheel);
      popup.removeEventListener('keydown', shortcuts);
    };
  }, []);
  const percent = Math.round(view.zoom * 100);
  return (
    <dialog ref={dialog} aria-label={tr('查看大图')} className="image-viewer" onClose={onClose}>
      <header>
        <strong className="viewer-name">{name}</strong>
        <span>
          {width} × {height}
        </span>
        <button
          type="button"
          aria-label={tr('关闭大图')}
          title={tr('关闭大图')}
          onClick={() => dialog.current?.close()}
        >
          <X size={22} />
        </button>
      </header>
      <figure
        className={`viewer-canvas${dragging ? ' dragging' : ''}`}
        ref={canvas}
        onPointerDown={(event) => {
          if (event.button !== 0 || points.current.size >= 2) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          points.current.set(event.pointerId, point(event.clientX, event.clientY));
          setDragging(true);
        }}
        onPointerMove={move}
        onLostPointerCapture={release}
        onPointerCancel={release}
        onPointerUp={release}
        onDoubleClick={(event) => {
          if (view.zoom > limits(view.turns).fit + 0.001) fitToWindow();
          else zoomBy(Math.max(2, 1 / view.zoom), point(event.clientX, event.clientY));
        }}
      >
        <img
          src={src}
          alt={name}
          draggable={false}
          width={width}
          height={height}
          style={{
            transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) rotate(${view.turns * 90}deg) scale(${view.zoom})`,
          }}
        />
      </figure>
      <div className="viewer-tools">
        <button
          type="button"
          aria-label={tr('缩小')}
          title={tr('缩小')}
          disabled={view.zoom <= Math.min(0.1, limits(view.turns).fit)}
          onClick={() => zoomBy(0.8)}
        >
          <ZoomOut size={19} />
        </button>
        <button
          type="button"
          className="viewer-scale"
          aria-label={tr('原始大小')}
          title={tr('原始大小')}
          onClick={() => setView({ ...view, ...center, zoom: 1 })}
        >
          {percent}%
        </button>
        <button
          type="button"
          aria-label={tr('放大')}
          title={tr('放大')}
          disabled={view.zoom >= 8}
          onClick={() => zoomBy(1.25)}
        >
          <ZoomIn size={19} />
        </button>
        <i />
        <button
          type="button"
          aria-label={tr('适应窗口')}
          title={tr('适应窗口')}
          onClick={() => fitToWindow()}
        >
          <Maximize size={18} />
        </button>
        <button
          type="button"
          aria-label={tr('向左旋转')}
          title={tr('向左旋转')}
          onClick={() => fitToWindow(-1)}
        >
          <RotateCcw size={19} />
        </button>
        <button
          type="button"
          aria-label={tr('向右旋转')}
          title={tr('向右旋转')}
          onClick={() => fitToWindow(1)}
        >
          <RotateCw size={19} />
        </button>
      </div>
    </dialog>
  );
}
