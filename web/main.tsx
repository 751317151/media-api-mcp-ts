import {
  CodeXml,
  FlaskConical,
  GalleryHorizontalEnd,
  History,
  Image,
  Images,
  Layers3,
  LayoutGrid,
  LoaderCircle,
  Radio,
  RefreshCw,
  Settings2,
  Video,
  Volume2,
  X,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import example from '../examples/multimedia.json';
import { initialPage, legacyStudio, localRetryDelays, request } from './api.js';
import { InterfaceTest, type Reference } from './image-studio.js';
import { labels as capabilityLabels, type Document, type Op, type Profile } from './profile.js';
import { SubmissionPanel, useSubmission } from './submission.js';
import { VisualProfiles } from './visual.js';
import './styles.css';
import './profiles.css';
import './models.css';
import './image-studio.css';

type Kind = 'image' | 'video' | 'audio';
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
type HistoryRow = {
  assets?: { asset_id: string; relative_path: string }[];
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
  credential?: { profile: string; secret: string },
  remove?: string,
) => Promise<State>;
export type State = {
  root: string;
  request_scope: string;
  active_requests: { id: string; phase: string; elapsed_ms: number }[];
  config_path: string;
  config: Document | null;
  credential_input?: boolean;
  revision: string;
  version: string;
  models: Model[];
  receipts: string[];
  tasks: {
    resume_with: string;
    task_id: string;
    status: 'pending' | 'in_use' | 'download';
    content_pending?: boolean;
    expires: number;
    progress: number | null;
    next_poll_at: number | null;
  }[];
  usage?: Usage;
  history: { items: HistoryRow[]; total: number; priced: number; estimated_usd: number };
};
type Item = {
  asset_id: string;
  tags?: string[];
  kind: Kind;
  name: string;
  path: string;
  bytes: number;
  modified: number;
};
type Page = 'overview' | 'config' | 'studio' | 'activity' | 'library';
const labels: Record<string, string> = capabilityLabels;
const statuses: Record<string, string> = {
  pending: '待查询',
  failed: '失败',
  completed: '已完成',
  cancelled: '已取消',
  partial: '部分完成',
};
const tabs = [
  { key: 'overview', label: '能力总览', icon: LayoutGrid },
  { key: 'config', label: '接口配置', icon: Settings2 },
  { key: 'activity', label: '任务与用量', icon: History },
  { key: 'library', label: '项目素材', icon: GalleryHorizontalEnd },
] as const;
const bands = [
  { key: 'image', label: '图片', icon: Image, ops: ['image', 'image_to_image', 'edit'] },
  { key: 'video', label: '视频', icon: Video, ops: ['video', 'image_video'] },
  { key: 'audio', label: '音频', icon: Volume2, ops: ['speech', 'audio', 'music'] },
] as const;

import { price, source, type Usage, usd } from './pricing.js';

const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const editorDefault = JSON.stringify(example, null, 2);
const rootName = (root: string) => root.split(/[/\\]/).filter(Boolean).at(-1) ?? root;
function Heading({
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
function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <p>{children}</p>
      {action}
    </div>
  );
}
function badge(ok: boolean) {
  return (
    <span className={`badge ${ok ? 'good' : 'muted'}`}>
      <i aria-hidden="true" />
      {ok ? '凭据就绪' : '待配置凭据'}
    </span>
  );
}
function Overview({ data, onConfig }: { data: State; onConfig: () => void }) {
  const [capability, setCapability] = useState<Kind | 'all'>('all');
  const profiles = [...new Set(data.models.map((m) => m.profile))];
  const filtered =
    capability === 'all'
      ? data.models
      : data.models.filter((m) =>
          bands.find((x) => x.key === capability)?.ops.some((op) => op === m.capability),
        );
  return (
    <>
      <Heading
        overline="WORKSPACE / CAPABILITIES"
        title="媒体能力总览"
        action={
          <button type="button" className="primary" onClick={onConfig}>
            <Settings2 size={17} /> 编辑接口配置
          </button>
        }
      >
        模型和凭据状态来自本地配置。实际调用权限请在“测试接口”中验证。
      </Heading>
      <section className="patchbay" aria-labelledby="route-heading">
        <div className="patch-heading">
          <div className="patch-icon">
            <Radio size={22} />
          </div>
          <div>
            <h2 id="route-heading">能力路由</h2>
            <p>
              {profiles.length} 个接口配置 · {data.models.length} 项模型能力
            </p>
          </div>
          <span className="local-chip">
            <i /> 本机 MCP
          </span>
        </div>
        <fieldset className="matrix" aria-label="按媒体能力筛选">
          {bands.map(({ key, label, icon: Icon, ops }) => {
            const entries = data.models.filter((m) => ops.some((op) => op === m.capability));
            const ready = entries.filter((m) => m.configured && m.enabled !== false).length;
            return (
              <button
                type="button"
                key={key}
                className={`band ${capability === key ? ' selected' : ''}`}
                aria-pressed={capability === key}
                onClick={() => setCapability(capability === key ? 'all' : key)}
              >
                <span className={`kind-icon ${key}`}>
                  <Icon size={20} />
                </span>
                <span className="band-label">
                  <strong>{label}</strong>
                  <small>{ops.map((x) => labels[x]).join(' · ')}</small>
                </span>
                <span className="band-count">
                  <b>{ready}</b>
                  <small>就绪</small>
                </span>
              </button>
            );
          })}
        </fieldset>
      </section>
      <section className="section" aria-labelledby="models-heading">
        <div className="section-head">
          <div>
            <p className="eyebrow">MODEL DIRECTORY</p>
            <h2 id="models-heading">模型目录</h2>
          </div>
          <span className="count">{filtered.length} 项</span>
        </div>
        {filtered.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>接口 / 模型</th>
                  <th>能力</th>
                  <th>本地状态</th>
                  <th>执行方式</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((m) => (
                  <tr key={[m.profile, m.model, m.capability].join('|')}>
                    <td>
                      <strong>{m.profile}</strong>
                      <code>{m.model || '未指定模型'}</code>
                    </td>
                    <td>
                      {labels[m.capability] ?? m.capability}
                      {m.capability === 'image_to_image' && (
                        <small className="input-limit">最多 {m.max_input_images} 张参考图</small>
                      )}
                    </td>
                    <td>
                      {m.enabled === false ? (
                        <span className="badge muted">已停用</span>
                      ) : (
                        badge(m.configured)
                      )}
                      {m.tags?.length ? <small className="model-tags">{m.tags.join(' · ')}</small> : null}
                    </td>
                    <td className="quiet">{m.async ? '异步任务' : '同步返回'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            action={
              <button type="button" className="secondary" onClick={onConfig}>
                去添加接口
              </button>
            }
          >
            {data.config
              ? '此类别还没有配置模型。'
              : '还没有接口配置。选择服务商预设或填写自定义 API 即可开始。'}
          </Empty>
        )}
      </section>
    </>
  );
}
function Configure({
  data,
  save,
  testing,
  onTest,
}: {
  data: State;
  save: Save;
  testing: boolean;
  onTest: (active: boolean) => void;
}) {
  const [text, setText] = useState(data.config ? JSON.stringify(data.config, null, 2) : '');
  const [rev, setRev] = useState(data.revision);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [formDirty, setFormDirty] = useState(false);
  const [presetError, setPresetError] = useState(false);
  const [templates, setTemplates] = useState<Record<string, Profile>>({});
  const [preset, setPreset] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    void request('/api/presets', { signal: abort.signal })
      .then((r) => r.json())
      .then((d) => {
        setTemplates(d.profiles);
        setPreset(d.default);
      })
      .catch(() => {
        if (!abort.signal.aborted) setPresetError(true);
      });
    return () => abort.abort();
  }, []);
  function previewPreset() {
    setError('');
    setMessage('');
    try {
      const base: Document = JSON.parse(text);
      const existing = base.profiles[preset];
      const update = templates[preset];
      if (!existing || !update || existing.base_url !== update.base_url) {
        setError('更新需要同名、同地址的已接入预设。其他接口请使用添加到草稿。');
        return;
      }
      const next = structuredClone(existing);
      const changes: string[] = [];
      // Only fill absent keys. Existing values, arrays, auth and custom request bodies stay intact.
      for (const group of ['images', 'audio', 'videos'] as const) {
        const defaults = update[group];
        if (!defaults) continue;
        const fields: Record<string, unknown> = { ...next[group] };
        for (const [key, value] of Object.entries(defaults)) {
          if (Object.hasOwn(fields, key)) continue;
          changes.push(`${group}.${key}`);
          fields[key] = value;
        }
        Object.assign(next, { [group]: fields });
      }
      if (!changes.length) {
        setMessage('没有可补充的预设字段。已有字段和模板保持原样。');
        return;
      }
      if (
        !window.confirm(
          `将为 ${preset} 补充 ${changes.join('、')}。可能启用新的能力。已有字段、地址和认证保持原样。填入草稿？`,
        )
      )
        return;
      base.profiles[preset] = next;
      setText(JSON.stringify(base, null, 2));
      setMessage('已补充预设字段。请核对草稿后保存。');
    } catch {
      setError('请先检查草稿中的 JSON 和接口名称。');
    }
  }
  function addPreset() {
    setError('');
    setMessage('');
    try {
      const base = text.trim() ? JSON.parse(text) : { version: 2, default: preset, profiles: {} };
      if (!base?.profiles || typeof base.profiles !== 'object' || Array.isArray(base.profiles))
        throw new Error();
      if (Object.hasOwn(base.profiles, preset)) {
        setError(`配置 ${preset} 已存在，未覆盖。`);
        return;
      }
      const profile = templates[preset];
      if (!profile) return;
      base.profiles[preset] = profile;
      setText(JSON.stringify(base, null, 2));
      setMessage(`已添加 ${preset} 到草稿。请核对模型和密钥环境变量后保存。`);
    } catch {
      setError('请先修复草稿中的 JSON 和 profiles 对象。');
    }
  }
  const source = data.config ? JSON.stringify(data.config, null, 2) : '';
  const [baseline, setBaseline] = useState(source);
  const dirty = text !== baseline;
  const stale = rev !== data.revision;
  useEffect(() => {
    if (!dirty && stale) {
      setText(source);
      setBaseline(source);
      setRev(data.revision);
      setMessage('已读取更新后的配置。');
      setError('');
    }
  }, [dirty, stale, source, data.revision]);
  useEffect(() => {
    if (!dirty && !formDirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, formDirty]);
  async function submit() {
    setError('');
    setMessage('');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setError('JSON 格式有误。请检查引号、括号和逗号。');
      return;
    }
    setSaving(true);
    try {
      const state = await save(parsed, rev);
      setText(JSON.stringify(state.config, null, 2));
      setBaseline(JSON.stringify(state.config, null, 2));
      setRev(state.revision);
      setMessage('配置已保存。下次工具调用会读取新配置。');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  function switchMode(next: 'form' | 'json') {
    if (saving) return;
    onTest(false);
    if (next === mode) return;
    if ((dirty || formDirty) && !window.confirm('切换编辑方式会放弃未保存的草稿，是否继续？')) return;
    setText(source);
    setBaseline(source);
    setRev(data.revision);
    setMessage('');
    setError('');
    setFormDirty(false);
    setMode(next);
  }
  return (
    <>
      <Heading
        overline="WORKSPACE / CONFIGURATION"
        title="接口配置"
        action={
          <fieldset className="mode-switch" aria-label="配置方式">
            <button
              type="button"
              disabled={saving}
              aria-pressed={!testing && mode === 'form'}
              onClick={() => switchMode('form')}
            >
              <Settings2 size={15} />
              表单配置
            </button>
            <button
              type="button"
              disabled={saving}
              aria-pressed={!testing && mode === 'json'}
              onClick={() => switchMode('json')}
            >
              <CodeXml size={16} />
              高级 JSON
            </button>
            <button type="button" disabled={saving} aria-pressed={testing} onClick={() => onTest(true)}>
              <FlaskConical size={15} />
              测试接口
            </button>
          </fieldset>
        }
      >
        {testing
          ? '仅测试已保存的配置。AI 可通过 MCP 直接传入素材，无需在此手动操作。'
          : mode === 'form'
            ? '选择服务商预设，或填写第三方 API 的地址、模型和凭据。'
            : '手动调整请求模板、参数和默认路由。请勿将密钥写入 JSON。'}
      </Heading>
      <div hidden={testing}>
        {presetError && (
          <p className="notice error" role="alert">
            无法读取预设，仍可配置自定义接口。
          </p>
        )}
        {mode === 'form' ? (
          <VisualProfiles
            data={data}
            presets={templates}
            save={save}
            dirty={formDirty}
            onDirty={setFormDirty}
            saving={saving}
            setSaving={setSaving}
          />
        ) : (
          <div className="editor-layout">
            <section className="panel editor-panel">
              <div className="editor-top">
                <div>
                  <p className="eyebrow">LOCAL CONFIG</p>
                  <h2>配置文件</h2>
                </div>
                <button
                  type="button"
                  className="secondary"
                  disabled={saving}
                  onClick={() => {
                    if (dirty && !window.confirm('载入示例将替换当前草稿，是否继续？')) return;
                    setText(editorDefault);
                    setMessage('已载入示例。请替换地址和模型后保存。');
                    setError('');
                  }}
                >
                  载入示例
                </button>
              </div>
              <p className="config-path">
                <code>{data.config_path}</code>
              </p>
              <label className="sr-only" htmlFor="config-json">
                接口配置 JSON
              </label>
              <textarea
                id="config-json"
                value={text}
                disabled={saving}
                onChange={(e) => {
                  setText(e.target.value);
                  setError('');
                  setMessage('');
                }}
                placeholder="载入示例，或粘贴现有配置"
                spellCheck={false}
                autoCapitalize="off"
              />
              <div className="editor-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    void submit();
                  }}
                  disabled={!dirty || saving || stale}
                >
                  {saving ? '保存中…' : '校验并保存'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={saving}
                  onClick={() => {
                    if (dirty && !window.confirm('放弃草稿并加载已保存的配置？')) return;
                    setText(source);
                    setBaseline(source);
                    setRev(data.revision);
                    setMessage('');
                    setError('');
                  }}
                >
                  还原当前配置
                </button>
                {dirty && <small>有未保存的更改</small>}
              </div>
              {dirty && stale && (
                <p className="notice error" role="alert">
                  磁盘配置已变化，草稿已保留。请复制需要的修改，再点击“还原当前配置”载入磁盘版本后合并。
                </p>
              )}
              {message && (
                <p className="notice" role="status">
                  {message}
                </p>
              )}
              {error && !stale && (
                <p className="notice error" role="alert">
                  {error}
                </p>
              )}
            </section>
            <aside className="panel editor-help">
              <Layers3 size={23} />
              <h2>服务商预设</h2>
              <div className="preset-box">
                <select
                  aria-label="服务商预设"
                  value={preset}
                  disabled={saving || !preset}
                  onChange={(e) => setPreset(e.target.value)}
                >
                  {Object.keys(templates).map((key) => (
                    <option key={key} value={key}>
                      {{
                        openai: 'OpenAI · 图片',
                        mengma: '梦马 · 图片',
                        gemini: 'Gemini · 图片',
                        flux: 'FLUX · 图片',
                        runway: 'Runway · 视频',
                        elevenlabs: 'ElevenLabs · 音频',
                      }[key] ?? key}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="secondary"
                  disabled={saving || !preset}
                  onClick={addPreset}
                >
                  添加到草稿
                </button>
                <button
                  className="secondary"
                  type="button"
                  disabled={saving || !preset || !text.trim()}
                  onClick={previewPreset}
                >
                  预览预设更新
                </button>
              </div>
              <p>
                预设仅通过本地模拟测试。更新仅补充缺失的能力和组级字段，已有操作模板需要手动比较。预设会保留已有接口。多个模型支持同一能力时，可在{' '}
                <code>defaults</code> 中指定首选接口。
              </p>
              <h2>自定义接口</h2>
              <ol>
                <li>
                  在 <code>profiles</code> 下添加一个名称，填入 API 地址和认证方式。
                </li>
                <li>
                  在 <code>images</code>、<code>videos</code> 或 <code>audio</code> 中声明模型和操作。
                </li>
                <li>
                  设置 <code>auth.key_env</code>，或删除该字段后在终端运行 <code>set-key</code>。
                </li>
              </ol>
              <p>
                同一份配置也可以从 Python 版复制过来。可以用 <code>doctor</code> 离线核对凭据。
              </p>
            </aside>
          </div>
        )}
      </div>
    </>
  );
}
const taskLabels = { pending: '待查询', in_use: '处理中', download: '待下载' };
const pageSize = 10;
function Receipts({ tasks }: { tasks: State['tasks'] }) {
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const filtered = tasks.filter((task) =>
    filter === 'workflow'
      ? task.resume_with === 'media_run_workflow'
      : filter === 'all' || task.status === filter,
  );
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages);
  const items = filtered.slice((current - 1) * pageSize, current * pageSize);
  return (
    <section className="section">
      <div className="section-head receipt-head">
        <h2>
          恢复码{' '}
          <span className="count" aria-live="polite">
            {filtered.length} 项
          </span>
        </h2>
        {!!tasks.length && (
          <select
            aria-label="筛选任务"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="all">全部任务</option>
            {Object.entries(taskLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
            <option value="workflow">仅工作流</option>
          </select>
        )}
      </div>
      {items.length ? (
        <ul aria-label="待恢复任务" className="receipts">
          {items.map((task) => (
            <li key={task.task_id}>
              <div className="receipt-state">
                <strong>
                  {task.content_pending && task.status === 'pending'
                    ? '已生成，待取件'
                    : taskLabels[task.status]}
                  {task.progress != null && ` · ${task.progress}%`}
                </strong>
                {task.progress != null && (
                  <progress value={task.progress} max="100" aria-label="任务进度" />
                )}
              </div>
              <div className="receipt-detail">
                <code>{task.task_id}</code>
                <span>
                  恢复工具 <code>{task.resume_with}</code>
                </span>
                {task.resume_with === 'media_run_workflow' && (
                  <span>
                    使用原计划，仅取回结果时传 <code>recover_only: true</code>
                  </span>
                )}
              </div>
              <div className="receipt-times">
                {task.next_poll_at != null &&
                  (task.next_poll_at >= task.expires ? (
                    <strong>到期前无法再次查询，请核对服务商记录</strong>
                  ) : (
                    <span>建议查询 {time.format(task.next_poll_at)}</span>
                  ))}
                <span>到期 {time.format(task.expires)}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>{tasks.length ? '没有符合筛选条件的任务。' : '暂无待恢复任务。'}</Empty>
      )}
      {pages > 1 && (
        <div className="receipt-pages">
          <button
            type="button"
            className="secondary"
            disabled={current === 1}
            onClick={() => setPage(current - 1)}
          >
            上一页
          </button>
          <span className="count" aria-live="polite">
            {current} / {pages}
          </span>
          <button
            type="button"
            className="secondary"
            disabled={current === pages}
            onClick={() => setPage(current + 1)}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}
function Activity({ data }: { data: State }) {
  const budget = data.config?.budget;
  return (
    <>
      <Heading overline="WORKSPACE / ACTIVITY" title="任务与用量">
        查看当前工作区的待恢复任务和提交记录。费用来自本地配置，仅供估算。
      </Heading>
      <div className="summary-strip">
        <div>
          <span>待查询或恢复</span>
          <strong>{data.receipts.length}</strong>
        </div>
        <div>
          <span>已记录提交</span>
          <strong>{data.history.total}</strong>
        </div>
        <div>
          <span>已定价提交估算</span>
          <strong>{data.history.priced ? price(data.history.estimated_usd) : '未知'}</strong>
          <small>未知 {data.history.total - data.history.priced} 笔</small>
        </div>
      </div>
      {budget && data.usage && (
        <section className="section">
          <div className="section-head">
            <h2>共享预算</h2>
            <small>按 UTC 结算 · 同一配置的所有项目</small>
          </div>
          <div className="summary-strip">
            <div>
              <span>单次上限</span>
              <strong>
                {budget.per_request_usd == null ? '未设置' : usd.format(budget.per_request_usd)}
              </strong>
            </div>
            <div>
              <span>今日预估 / 上限</span>
              <strong>
                {usd.format(data.usage.daily_used_usd)} /{' '}
                {budget.daily_usd == null ? '—' : usd.format(budget.daily_usd)}
              </strong>
              {data.usage.daily_remaining_usd != null && (
                <small>剩余 {usd.format(data.usage.daily_remaining_usd)}</small>
              )}
            </div>
            <div>
              <span>本月预估 / 上限</span>
              <strong>
                {usd.format(data.usage.monthly_used_usd)} /{' '}
                {budget.monthly_usd == null ? '—' : usd.format(budget.monthly_usd)}
              </strong>
              {data.usage.monthly_remaining_usd != null && (
                <small>剩余 {usd.format(data.usage.monthly_remaining_usd)}</small>
              )}
            </div>
          </div>
        </section>
      )}
      <Receipts tasks={data.tasks} />
      <section className="section">
        <div className="section-head">
          <h2>最近的提交</h2>
        </div>
        {data.history.items.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>提交时间</th>
                  <th>接口 / 能力</th>
                  <th>状态</th>
                  <th>已保存 / 请求</th>
                  <th>估算</th>
                </tr>
              </thead>
              <tbody>
                {data.history.items.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{time.format(row.created)}</code>
                    </td>
                    <td>
                      <strong>{row.profile}</strong>
                      <span className="quiet">{labels[row.action] ?? row.action}</span>
                    </td>
                    <td>{statuses[row.status] ?? row.status}</td>
                    <td>
                      {row.saved} / {row.requested}
                      {!!row.assets?.length && (
                        <details>
                          <summary>结果文件</summary>
                          {row.assets.map((a) => (
                            <p key={a.asset_id} className="asset-source">
                              {a.relative_path}
                              <br />
                              <code>{a.asset_id}</code>
                            </p>
                          ))}
                        </details>
                      )}
                    </td>
                    <td>
                      {price(row.estimated_usd)}
                      <span className="quiet">{source(row.price_source)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>还没有提交记录。首次提交后会出现在这里。</Empty>
        )}
      </section>
    </>
  );
}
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
  if (!info) return <p>正在核对来源…</p>;
  if (info.status !== 'known') return <p>来源未知</p>;
  return (
    <section className="asset-source" aria-label="生成来源">
      <strong>生成来源</strong>
      <p>
        {info.profile} · {labels[info.capability ?? '']} · {info.model || '默认模型'}
      </p>
      <small>提交记录 {info.history_id}</small>
      {!!info.inputs?.length && (
        <>
          <p>按提交顺序排列的参考素材</p>
          <ol>
            {info.inputs.map((input) => (
              <li key={input.position}>
                {input.type === 'external' ? (
                  '外部上传'
                ) : input.type === 'unavailable' ? (
                  '素材已变化或不可用'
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
function Library({ onUse }: { onUse: (item: Item, revision: string) => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [tag, setTag] = useState('');
  const tags = Array.from(new Set(items.flatMap((item) => item.tags ?? []))).sort();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [selected, setSelected] = useState<Item>();
  const [preview, setPreview] = useState('');
  const [imageRevision, setImageRevision] = useState('');
  const [previewError, setPreviewError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const abort = new AbortController();
    void request('/api/files', { signal: abort.signal })
      .then((r) => r.json())
      .then((data) => setItems(data.items))
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, []);
  useEffect(() => {
    if (!selected) return;
    if (!dialog.current?.open) dialog.current?.showModal();
    const abort = new AbortController();
    let objectUrl = '';
    void request(`/api/preview/${selected.kind}/${encodeURIComponent(selected.name)}`, {
      signal: abort.signal,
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
        if (!abort.signal.aborted) setPreviewError('无法预览。可从下方路径打开原文件。');
      });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [selected]);
  return (
    <>
      <Heading overline="WORKSPACE / LIBRARY" title="项目素材">
        查看当前工作区最近的 120 项素材。预览从本机读取，不会重新访问供应商。
      </Heading>
      {busy ? (
        <Empty>正在读取素材…</Empty>
      ) : error ? (
        <p role="alert" className="notice error">
          {error}
        </p>
      ) : items.length ? (
        <div className="library-list">
          {tags.length > 0 && (
            <label className="field">
              <span>素材标签</span>
              <select value={tag} aria-label="素材标签" onChange={(e) => setTag(e.target.value)}>
                <option value="">全部标签</option>
                {tags.map((label) => (
                  <option key={label}>{label}</option>
                ))}
              </select>
            </label>
          )}
          {items
            .filter((item) => !tag || item.tags?.includes(tag))
            .map((item) => {
              const band = bands.find((b) => b.key === item.kind);
              const Icon = band?.icon ?? Image;
              return (
                <button
                  type="button"
                  className="asset-row"
                  key={`${item.kind}|${item.name}`}
                  onClick={() => {
                    setPreview('');
                    setPreviewError('');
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
                  <span className="quiet">预览</span>
                </button>
              );
            })}
        </div>
      ) : (
        <Empty>暂无素材。生成文件会按媒体类型保存在配置的输出目录。</Empty>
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
                aria-label="关闭预览"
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
              <p role="status">{previewError || '正在加载预览…'}</p>
            )}
            <p className="config-path">
              <code>{selected.path}</code>
            </p>
            <AssetSource key={selected.asset_id} id={selected.asset_id} />
            {selected.kind === 'image' && preview && imageRevision && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  dialog.current?.close();
                  onUse(selected, imageRevision);
                }}
              >
                <Images size={16} /> 用于接口测试
              </button>
            )}
          </>
        )}
      </dialog>
    </>
  );
}
function App() {
  const [page, setPage] = useState<Page>(initialPage);
  const [data, setData] = useState<State>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [testAction, setTestAction] = useState(legacyStudio ? 'image_to_image' : '');
  const [references, setReferences] = useState<Reference[]>([]);
  const submission = useSubmission(data, page === 'activity' || page === 'studio');
  const latestRead = useRef(0);
  const readFailures = useRef(0);
  // Refresh shared counters and receipt rows when another tab or MCP process finishes.
  useEffect(() => {
    if (busy) return;
    const failures = readFailures.current;
    if (data ? page !== 'activity' || !data.active_requests.length : !failures) return;
    const refreshState = () => {
      if (!document.hidden) setRefresh((n) => n + 1);
    };
    const update = () => {
      if (document.hidden) return;
      readFailures.current = 0;
      refreshState();
    };
    const delay = failures ? localRetryDelays[failures - 1] : 2500;
    const timer = delay === undefined ? undefined : window.setTimeout(refreshState, delay);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('online', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('online', update);
    };
  }, [page, data, busy]);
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
          readFailures.current = 0;
          setData(next);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted && latestRead.current === readId) {
          readFailures.current++;
          setError(e.message);
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [refresh]);
  const save: Save = async (json, revision, credential, remove) => {
    const r = await request('/api/config', {
      method: remove ? 'DELETE' : 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(remove ? { profile: remove, revision } : { config: json, revision, credential }),
    });
    const next = await r.json();
    latestRead.current++;
    readFailures.current = 0;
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
            <small>MCP 控制台</small>
          </div>
        </div>
        <div className="workspace-identity">
          <span className="eyebrow">WORKSPACE</span>
          <strong title={data?.root}>{data ? rootName(data.root) : '本地项目'}</strong>
        </div>
        <nav aria-label="控制台页面">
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
          仅本机访问<span>v{data?.version ?? '0.2.0'}</span>
        </div>
      </aside>
      <main id="main">
        <div className="top-row">
          <span className="workspace-path" title={data?.root}>
            {data?.root ?? 'Media API MCP'}
          </span>
          <button
            type="button"
            aria-label="刷新工作区"
            className="secondary refresh"
            disabled={busy}
            onClick={() => {
              readFailures.current = 0;
              submission.refresh();
              setRefresh((x) => x + 1);
            }}
          >
            {busy ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
            <span>刷新</span>
          </button>
        </div>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        {data && (
          <div hidden={page !== 'config' && page !== 'studio'}>
            <Configure
              data={data}
              save={save}
              testing={page === 'studio'}
              onTest={(active) => setPage(active ? 'studio' : 'config')}
            />
          </div>
        )}
        {data && (
          <>
            {(page === 'activity' || page === 'studio') && (
              <SubmissionPanel tracking={submission} activity={page === 'activity'} />
            )}
            <div hidden={page !== 'studio'}>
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
            </div>
          </>
        )}
        {data ? (
          page === 'overview' ? (
            <Overview data={data} onConfig={() => setPage('config')} />
          ) : page === 'config' || page === 'studio' ? null : page === 'activity' ? (
            <Activity data={data} />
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
            正在读取工作区…
          </p>
        ) : null}
      </main>
    </div>
  );
}
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
