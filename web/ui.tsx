import { Image, Video, Volume2 } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import example from '../examples/multimedia.json';
import { locale, tr } from './i18n.js';
import type { Usage } from './pricing.js';
import { labels as capabilityLabels, type Document, type Op } from './profile.js';

export type Kind = 'image' | 'video' | 'audio';
export type Model = {
  profile: string;
  model: string;
  capability: string;
  configured: boolean;
  enabled?: boolean;
  tags?: string[];
  voices?: string[];
  response_format?: string;
  async: boolean;
  cancellable: boolean;
  estimated_usd?: number;
  size?: string;
  max_count?: number;
  max_input_images?: number;
  prompt_max?: number;
  controls: string[];
  voice?: string;
  durations?: number[];
  duration?: number;
  fps?: number;
  speed?: number;
  sizes?: string[];
  duration_range?: number[];
  params?: Op['params'];
};
export type HistoryRow = {
  id: string;
  created: number;
  profile: string;
  action: string;
  status: string;
  saved: number;
  requested: number;
  estimated_usd: number | null;
  price_source?: string;
  model?: string;
};
export type Save = (
  json: unknown,
  revision: string,
  options?: {
    credential?: { profile: string; secret: string };
    remove?: string;
    confirm_history?: boolean;
  },
) => Promise<State>;
export type WebDavStatus = {
  configured: boolean;
  url?: string;
  path?: string;
  exists?: boolean;
  etag?: string | null;
  modified?: string | null;
  bytes?: number | null;
  synced?: boolean;
  error?: string;
};
export type ActivityQuery = { status: string; offset: number; history_offset: number };
export type State = {
  root: string;
  request_scope: string;
  active_requests: { id: string; phase: string; elapsed_ms: number }[];
  config_path: string;
  config: Document | null;
  history_may_exist?: boolean;
  backup?: { path: string; revision: string; bytes: number; modified: number; history_days: number } | null;
  credential_input?: boolean;
  revision: string;
  version: string;
  models: Model[];
  task_page: { status: string; offset: number; total: number; all_total: number; pollable: number };
  tasks: {
    resume_with: string;
    task_id: string;
    status: 'pending' | 'in_use' | 'download';
    kind: string | null;
    content_pending?: boolean;
    cancellable?: boolean;
    expires: number;
    progress: number | null;
    next_poll_at: number | null;
  }[];
  usage?: Usage;
  history: { items: HistoryRow[]; total: number; priced: number; estimated_usd: number; offset: number };
  webdav?: WebDavStatus;
};

export const labels: Record<string, string> = capabilityLabels;
export const bands = [
  {
    key: 'image',
    get label() {
      return tr('图片');
    },
    icon: Image,
    ops: ['image', 'image_to_image', 'edit'],
  },
  {
    key: 'video',
    get label() {
      return tr('视频');
    },
    icon: Video,
    ops: ['video', 'image_video'],
  },
  {
    key: 'audio',
    get label() {
      return tr('音频');
    },
    icon: Volume2,
    ops: ['speech', 'audio', 'music'],
  },
] as const;
// 时间格式随界面语言切换，按语言缓存格式化器。
const formatters: Record<string, Intl.DateTimeFormat> = {};
export const time = {
  format: (value: number | Date) => {
    const key = locale() === 'en' ? 'en-US' : 'zh-CN';
    let formatter = formatters[key];
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(key, { dateStyle: 'short', timeStyle: 'short' });
      formatters[key] = formatter;
    }
    return formatter.format(value);
  },
};
export const editorDefault = JSON.stringify(example, null, 2);
export const rootName = (root: string) => root.split(/[/\\]/).filter(Boolean).at(-1) ?? root;

export function Heading({
  overline,
  title,
  children,
  action,
}: {
  overline: string;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <header className="intro">
      <div>
        <p className="eyebrow">{overline}</p>
        <h1>{title}</h1>
        <p className="lede">{children}</p>
      </div>
      {action}
    </header>
  );
}
export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <p>{children}</p>
      {action}
    </div>
  );
}
export function badge(ok: boolean) {
  return (
    <span className={`badge ${ok ? 'good' : 'muted'}`}>
      <i aria-hidden="true" />
      {ok ? tr('凭据就绪') : tr('待配置凭据')}
    </span>
  );
}
// 把翻译模板中的 {} 依次替换为行内代码元素，避免中英文语序不同导致句子被拆碎。
export function CodeSlots({ text, codes }: { text: string; codes: string[] }) {
  const parts = text.split('{}');
  return (
    <>
      {parts.map((part, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 模板分段来自静态文案，顺序固定不变
        <Fragment key={index}>
          {part}
          {index < codes.length && <code>{codes[index]}</code>}
        </Fragment>
      ))}
    </>
  );
}
