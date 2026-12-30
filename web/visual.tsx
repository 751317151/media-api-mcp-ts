import {
  Check,
  ChevronRight,
  Network,
  Plus,
  Route,
  Server,
  SlidersHorizontal,
  Trash2,
  Undo2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog, type ConfirmRequest } from './confirm.js';
import { importedDraft } from './curl.js';
import { CurlImport } from './curl-import.js';
import { Capabilities, Credentials, Field, operationIcon, referenceSummary } from './fields.js';
import { tr } from './i18n.js';
import { ModelCatalog } from './models.js';
import {
  actions,
  createDraft,
  type Document,
  type Draft,
  editDraft,
  getOperation,
  labels,
  normalizedBase,
  type Profile,
  providers,
  removeProfile,
  routePreview,
  routes,
  saveDraft,
  templates,
} from './profile.js';
import { type Save, type State, time } from './ui.js';

function RequestPreview({ draft, base }: { draft: Draft; base: string }) {
  return (
    <section className="panel preview-routes" aria-label={tr('请求预览')}>
      <h3>
        <Network size={17} />
        {tr('请求预览')}
      </h3>
      <div className="endpoint-list">
        {draft.active.map((a) => {
          const Icon = operationIcon(a);
          const op = getOperation(draft.profile, a);
          const url = routePreview(draft.profile, a, base);
          return (
            <div className="endpoint" key={a}>
              <span className="route-pin">
                <Icon size={15} />
              </span>
              <strong>{labels[a]}</strong>
              <span className="http-method">POST</span>
              <code>{url || `…/${op?.path || routes[a][2]}`}</code>
              {a === 'image_to_image' && op && (
                <code className="reference-format">{referenceSummary(op)}</code>
              )}
              {op?.poll && <code className="get-path">GET {op.poll.path}</code>}
            </div>
          );
        })}
      </div>
      <p>
        {draft.active.length
          ? tr('保存时不会向服务商发送请求或上传图片。')
          : tr('选择媒体能力后查看请求地址。')}
      </p>
    </section>
  );
}
function SystemSettings({ value, change }: { value: Document; change: (v: Document) => void }) {
  const moneyFields = [
    ['per_request_usd', tr('单次上限（美元）'), 0, 100000000, 0.000001],
    ['daily_usd', tr('每日上限（美元）'), 0, 100000000, 0.000001],
    ['monthly_usd', tr('每月上限（美元）'), 0, 100000000, 0.000001],
    ['max_count', tr('单次最多生成图片'), 1, 4, 1],
    ['max_duration_seconds', tr('单次时长上限（秒）'), 0.001, 3600, 'any'],
  ] as const;
  return (
    <section className="routing">
      <h2>{tr('系统设置')}</h2>
      <p className="field-help">{tr('下次调用生效，使用同一配置的所有项目共享这些设置。')}</p>
      <div className="form-grid">
        <Field
          label={tr('进程并发数')}
          type="number"
          min={1}
          max={32}
          placeholder={tr('默认 4')}
          value={value.max_concurrency}
          set={(v) => change({ ...value, max_concurrency: v ? Number(v) : undefined })}
        />
        <Field
          label={tr('提交历史保留天数')}
          type="number"
          min={0}
          max={365}
          placeholder={tr('默认 30')}
          value={value.history_days}
          set={(v) => change({ ...value, history_days: v ? Number(v) : undefined })}
        />
        <p className="field-help wide">
          {tr(
            '保存为 0 会清除该配置下所有项目的提交历史和素材关联。项目文件、回执、预算和请求去重记录保留。',
          )}
        </p>
        <h3 className="wide">{tr('共享预算')}</h3>
        {moneyFields.map(([key, label, min, max, step]) => (
          <Field
            key={key}
            label={label}
            type="number"
            min={min}
            max={max}
            step={step}
            placeholder={tr('不限')}
            value={value.budget?.[key]}
            set={(v) => {
              const budget = { ...value.budget };
              if (v) budget[key] = Number(v);
              else delete budget[key];
              change({ ...value, budget: Object.keys(budget).length ? budget : undefined });
            }}
          />
        ))}
        <p className="field-help wide">
          {tr(
            '金额按 UTC 累计。留空表示不限，0 美元仅允许已标为免费的请求。启用金额上限前请先配置各操作或模型的单次估价。失败和取消也可能计费。',
          )}
        </p>
      </div>
    </section>
  );
}
function Routing({ value, change }: { value: Document; change: (p: Document) => void }) {
  return (
    <section className="routing">
      <h2>{tr('默认路由')}</h2>
      <p className="field-help">
        {tr('当 Agent 没有指定接口时，按下面的选择调用。各项能力的设置优先于全局默认。')}
      </p>
      <div className="form-grid">
        <label className="field wide">
          <span>{tr('全局默认接口')}</span>
          <select
            aria-label={tr('全局默认接口')}
            value={value.default}
            onChange={(e) => change({ ...value, default: e.target.value })}
          >
            {Object.keys(value.profiles).map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        {actions.map((a) => {
          const names = providers(value, a);
          if (!names.length) return null;
          const fallback = names.includes(value.default)
            ? value.default
            : names.length === 1
              ? names[0]
              : null;
          return (
            <label key={a} className="field">
              <span>{labels[a]}</span>
              <select
                aria-label={labels[a]}
                value={value.defaults?.[a] ?? ''}
                onChange={(e) => {
                  const defaults = { ...value.defaults };
                  if (e.target.value) defaults[a] = e.target.value;
                  else delete defaults[a];
                  change({ ...value, defaults });
                }}
              >
                <option value="">{fallback ? tr('自动 · {}', fallback) : tr('由 Agent 指定接口')}</option>
                {names.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
          );
        })}
      </div>
    </section>
  );
}
function initial(doc: Document | null, selected?: string) {
  if (!doc) return createDraft(null);
  return editDraft(doc, selected && Object.hasOwn(doc.profiles, selected) ? selected : doc.default);
}
export function VisualProfiles({
  data,
  save,
  restore,
  presets,
  dirty,
  onDirty,
  saving,
  setSaving,
}: {
  data: State;
  save: Save;
  restore: (revision: string) => Promise<State>;
  presets: Record<string, Profile>;
  dirty: boolean;
  onDirty: (value: boolean) => void;
  saving: boolean;
  setSaving: (value: boolean) => void;
}) {
  const [base, setBase] = useState(data);
  const [draft, setDraft] = useState(() => initial(data.config));
  const [settings, setSettings] = useState(false);
  const [routing, setRouting] = useState<Document | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest>();

  const [generation, setGeneration] = useState(0);
  const stale = base.revision !== data.revision;
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || message || (dirty && stale)) feedback.current?.scrollIntoView({ block: 'nearest' });
  }, [error, message, dirty, stale]);
  const secret = useRef<HTMLInputElement>(null);
  const [secretVersion, setSecretVersion] = useState(0);
  const form = useRef<HTMLFormElement>(null);

  const cfg = base.config;
  const { profile: p, original } = draft;
  const previous = original ? cfg?.profiles[original] : undefined;
  const effectiveBase = p.base_url === previous?.base_url ? p.base_url : normalizedBase(p, draft.active);
  const moved =
    !!previous &&
    (draft.name.trim() !== original ||
      effectiveBase.replace(/\/+$/, '') !== previous.base_url.replace(/\/+$/, ''));
  const ready = !!original && data.models.some((m) => m.profile === original && m.configured);
  const stored = ready && !moved && previous?.auth?.type !== 'none' && !previous?.auth?.key_env;
  const profiles = Object.keys(cfg?.profiles ?? {});
  function reset(d: Draft, status = '') {
    if (secret.current) secret.current.value = '';
    setSettings(false);
    setRouting(null);
    setDraft(d);
    onDirty(false);
    setError('');
    setMessage(status);
    setGeneration((n) => n + 1);
  }
  function load(next: State, selection?: string, status = '') {
    setBase(next);
    reset(initial(next.config, selection), status);
  }
  // 从上一份备份恢复配置：成功后用返回状态刷新表单并提示。
  async function restoreBackup() {
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const next = await restore(data.revision);
      load(next, original, tr('已从备份恢复配置。'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  function change(d: Draft) {
    setDraft(d);
    onDirty(true);
    setError('');
    setMessage('');
  }
  const update = (patch: Partial<Profile>) => change({ ...draft, profile: { ...p, ...patch } });
  // 有未保存修改时先弹确认框，确认后再执行会丢失草稿的操作。
  function guard(action: () => void) {
    if (!dirty) {
      action();
      return;
    }
    setConfirm({
      title: tr('放弃未保存的修改'),
      message: tr('放弃当前表单中未保存的修改？'),
      confirmLabel: tr('放弃修改'),
      onConfirm: action,
    });
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only reload clean forms after a disk revision changes.
  useEffect(() => {
    if (!dirty && stale) load(data, original, tr('已读取更新后的配置。'));
  }, [data, dirty, stale, original]);
  async function performSubmit(remove: boolean) {
    setMessage('');
    setError('');
    try {
      const next =
        remove && cfg && original ? removeProfile(cfg, original) : (routing ?? saveDraft(cfg, draft));
      const name = draft.name.trim();
      const value = remove || routing ? '' : (secret.current?.value.trim() ?? '');
      if (value && !data.credential_input) throw Error(tr('请重启本地控制台以启用系统凭据库写入。'));
      if (value && !/^[!-~]{1,4096}$/.test(value))
        throw Error(tr('API Key 含空格或无效字符，请只粘贴密钥本身。'));
      setSaving(true);
      const updated = await save(
        next,
        base.revision,
        value ? { profile: name, secret: value } : undefined,
        next === null ? original : undefined,
      );
      const configured = updated.models.some((m) => m.profile === name && m.configured);
      const status = remove
        ? tr('已删除 {}。', original)
        : routing
          ? settings
            ? tr('系统设置已保存。')
            : tr('默认路由已保存。')
          : tr(
              '已保存 {}。{}',
              name,
              configured ? tr('下次调用即生效。') : tr('尚未找到凭据，请补充密钥或检查环境变量。'),
            );
      load(updated, remove ? undefined : routing ? original : name, status);
    } catch (e) {
      const detail = (e as Error).message;
      setError(
        detail.startsWith('Invalid local configuration')
          ? tr('部分参数不符合接口要求。请检查尺寸、时长、请求路径和轮询设置。 {}', detail)
          : detail,
      );
    } finally {
      setSaving(false);
    }
  }
  function submit(remove = false) {
    if (saving || stale) return;
    if (remove) {
      if (!original || !cfg) return;
      setConfirm({
        title: tr('删除接口'),
        message: tr(
          '删除接口 {}？{} {}',
          original,
          profiles.length === 1 ? tr('最后一份配置会移到 .bak 备份。') : tr('相关默认路由将重新选择。'),
          tr('系统凭据库中的密钥会保留。'),
        ),
        confirmLabel: tr('删除接口'),
        onConfirm: () => {
          void performSubmit(true);
        },
      });
      return;
    }
    if (
      !routing &&
      previous?.auth?.key_env &&
      previous.auth.key_env === p.auth?.key_env &&
      moved &&
      previous.base_url !== effectiveBase
    ) {
      setConfirm({
        title: tr('更改基础地址'),
        message: tr('基础地址已更改。后续调用将向新地址发送原环境变量对应的密钥，确认更改？'),
        confirmLabel: tr('确认更改'),
        onConfirm: () => {
          void performSubmit(false);
        },
      });
      return;
    }
    void performSubmit(false);
  }
  function select(next: Draft, route: boolean | 'settings' = false) {
    guard(() => {
      reset(next);
      if (route) setRouting(cfg);
      setSettings(route === 'settings');
      if (form.current && form.current.getBoundingClientRect().top < 0)
        form.current.scrollIntoView({ block: 'start' });
    });
  }
  return (
    <div className="visual-layout">
      <form
        ref={form}
        autoComplete="off"
        className="panel profile-form"
        aria-label={tr('接口表单')}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        onInvalidCapture={(e) => {
          let details = (e.target as HTMLElement).closest('details');
          while (details) {
            details.open = true;
            details = details.parentElement?.closest('details') ?? null;
          }
        }}
      >
        <fieldset
          disabled={saving}
          className="form-content"
          key={generation}
          onInput={(e) => {
            if (e.target === secret.current) {
              setSecretVersion((value) => value + 1);
              onDirty(true);
              setError('');
              setMessage('');
            }
          }}
        >
          {routing && settings ? (
            <SystemSettings
              value={routing}
              change={(v) => {
                setRouting(v);
                onDirty(true);
                setError('');
                setMessage('');
              }}
            />
          ) : routing ? (
            <Routing
              value={routing}
              change={(v) => {
                setRouting(v);
                onDirty(true);
                setError('');
                setMessage('');
              }}
            />
          ) : (
            <>
              <div className="provider-head">
                <h2>
                  <SlidersHorizontal size={18} />
                  {original ? tr('编辑接口') : tr('添加接口')}
                </h2>
                {original ? (
                  <span className={ready ? 'badge good' : 'badge muted'}>
                    <i />
                    {ready ? tr('已保存 · 就绪') : tr('待配置凭据')}
                  </span>
                ) : (
                  <label className="template-select">
                    <span>{tr('接口模板')}</span>
                    <select
                      aria-label={tr('接口模板')}
                      value={draft.template}
                      onChange={(e) => {
                        const name = e.target.value;
                        select(createDraft(cfg, name, presets[name]));
                      }}
                    >
                      {['custom', ...Object.keys(presets)].map((k) => (
                        <option key={k} value={k}>
                          {templates[k] ?? k}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {!original && (
                <CurlImport
                  apply={(item, reference) => {
                    guard(() => {
                      reset(importedDraft(item, draft.name, reference));
                      onDirty(true);
                    });
                  }}
                />
              )}
              <div className="form-grid connection-grid">
                <Field
                  label={tr('接口名称')}
                  value={draft.name}
                  set={(name) => change({ ...draft, name })}
                  maxLength={48}
                  placeholder={tr('如 my_studio')}
                />
                <Field
                  label={tr('API 基础地址')}
                  value={p.base_url}
                  set={(base_url) => update({ base_url })}
                  maxLength={2048}
                  placeholder="https://api.example.com/v1"
                />
                <Field
                  label={tr('接口生成并发上限')}
                  type="number"
                  min={1}
                  max={32}
                  placeholder={tr('沿用进程并发限制')}
                  value={p.max_concurrency}
                  set={(v) => update({ max_concurrency: v ? Number(v) : undefined })}
                />
                <p className="field-help wide">
                  {effectiveBase !== p.base_url.trim()
                    ? tr('已识别完整请求路径，基础地址将保存为 {}', effectiveBase)
                    : tr('保留版本前缀（如 /v1），下方单独填写各项能力的请求路径。')}
                </p>
              </div>
              <Credentials
                draft={draft}
                secret={secret}
                stored={stored}
                moved={moved}
                env={presets[draft.template]?.auth?.key_env ?? previous?.auth?.key_env ?? undefined}
                change={(auth) => update({ auth })}
              />
              <ModelCatalog
                draft={draft}
                change={change}
                base={effectiveBase}
                revision={base.revision}
                stale={stale}
                secret={secret}
                secretVersion={secretVersion}
              >
                <Capabilities draft={draft} change={change} />
              </ModelCatalog>
            </>
          )}
        </fieldset>
        <div ref={feedback} className="profile-actions">
          {dirty && stale ? (
            <p className="notice error" role="alert">
              {tr('磁盘配置已变化，草稿已保留。请记录所需修改，再还原当前配置。')}
            </p>
          ) : error ? (
            <p className="notice error" role="alert">
              {error}
            </p>
          ) : message ? (
            <p className="notice" role="status">
              {message}
            </p>
          ) : null}
          <div className="button-row">
            <button
              className="primary"
              type="submit"
              disabled={saving || stale || (!dirty && !!(original || routing))}
            >
              <Check size={16} />
              {saving
                ? tr('保存中…')
                : routing
                  ? settings
                    ? tr('保存设置')
                    : tr('保存路由')
                  : tr('保存接口')}
            </button>
            <button
              className="secondary"
              type="button"
              disabled={saving}
              onClick={() => {
                guard(() => load(data, original));
              }}
            >
              {stale ? tr('还原当前配置') : routing || (!original && cfg) ? tr('取消') : tr('重置')}
            </button>
            {dirty && <small>{tr('未保存')}</small>}
            {original && previous && !routing && (
              <button
                type="button"
                className="secondary"
                disabled={saving || stale || dirty}
                onClick={() => {
                  const copy = createDraft(cfg, original.slice(0, 40), previous);
                  reset({ ...copy, template: 'custom' }, tr('已复制为新草稿。请为新接口单独配置凭据。'));
                  onDirty(true);
                }}
              >
                {tr('复制接口')}
              </button>
            )}
            {original && !routing && (
              <button
                className="remove-profile"
                type="button"
                disabled={saving || stale}
                onClick={() => void submit(true)}
              >
                <Trash2 size={15} />
                {tr('删除接口')}
              </button>
            )}
            {data.backup && (
              <button
                className="secondary"
                type="button"
                disabled={saving}
                onClick={() =>
                  setConfirm({
                    title: tr('恢复上一份备份'),
                    message:
                      tr(
                        '备份保存于 {}，大小 {}。恢复后当前配置会保存为新的 .bak 备份。',
                        time.format(data.backup?.modified ?? Date.now()),
                        `${((data.backup?.bytes ?? 0) / 1024).toFixed(1)} KB`,
                      ) + (dirty ? tr('未保存的草稿会被放弃。') : ''),
                    confirmLabel: tr('恢复备份'),
                    danger: true,
                    onConfirm: () => {
                      void restoreBackup();
                    },
                  })
                }
              >
                <Undo2 size={16} />
                {tr('恢复上一份备份')}
              </button>
            )}
          </div>
        </div>
      </form>
      <aside className="profile-rail">
        <section className="panel profile-list">
          <div className="rail-heading">
            <h3>
              <Server size={17} />
              {tr('已接入接口')}
            </h3>
            <span className="count">{profiles.length}</span>
          </div>
          {cfg ? (
            <>
              {profiles.map((name) => {
                const ok = data.models.some((m) => m.profile === name && m.configured);
                return (
                  <button
                    type="button"
                    key={name}
                    className="profile-link"
                    aria-label={tr('编辑 {}', name)}
                    aria-pressed={!routing && original === name}
                    disabled={saving}
                    onClick={() => select(editDraft(cfg, name))}
                  >
                    <span className={ok ? 'dot online' : 'dot'} />
                    <span>
                      <strong>{name}</strong>
                      <small>
                        {ok ? tr('就绪') : tr('待配置凭据')}
                        {cfg.default === name ? tr(' · 全局默认') : ''}
                      </small>
                    </span>
                    <ChevronRight size={15} />
                  </button>
                );
              })}
              <button
                type="button"
                disabled={saving}
                className="secondary add-profile"
                onClick={() => select(createDraft(cfg))}
              >
                <Plus size={16} />
                {tr('添加接口')}
              </button>
              {profiles.length > 0 && (
                <button
                  type="button"
                  className="route-default"
                  disabled={saving}
                  aria-pressed={!!routing && !settings}
                  onClick={() => select(initial(cfg, original), true)}
                >
                  <Route size={15} />
                  {tr('默认路由')}
                  <ChevronRight size={15} />
                </button>
              )}
              <button
                type="button"
                className="route-default"
                disabled={saving}
                aria-pressed={settings}
                onClick={() => select(initial(cfg, original), 'settings')}
              >
                <SlidersHorizontal size={15} />
                {tr('系统设置')}
                <ChevronRight size={15} />
              </button>
            </>
          ) : (
            <p className="empty-profiles">
              {tr('保存第一个接口后，可在这里切换服务商、编辑配置或添加更多接口。')}
            </p>
          )}
        </section>
        {!routing && <RequestPreview draft={draft} base={effectiveBase} />}
        <details className="file-info">
          <summary>{tr('配置文件位置')}</summary>
          <code>{data.config_path}</code>
          <p>{tr('使用这份配置的工作区会同步生效。')}</p>
        </details>
      </aside>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(undefined)} />
    </div>
  );
}
