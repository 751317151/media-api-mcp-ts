import {
  Check,
  ChevronRight,
  CodeXml,
  FlaskConical,
  Network,
  Plus,
  Server,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog, type ConfirmRequest } from './confirm.js';
import { importedDraft } from './curl.js';
import { CurlImport } from './curl-import.js';
import { Capabilities, Credentials, Field, operationIcon, referenceSummary } from './fields.js';
import { tr } from './i18n.js';
import { ModelCatalog } from './models.js';
import {
  createDraft,
  type Document,
  type Draft,
  editDraft,
  formActions,
  formLabel,
  getOperation,
  normalizedBase,
  type Profile,
  removeProfile,
  replaceProfile,
  routePreview,
  routes,
  saveDraft,
  templates,
} from './profile.js';
import { saveConfirmation } from './restore.js';
import type { Save, State } from './ui.js';

function RequestPreview({ draft, base }: { draft: Draft; base: string }) {
  return (
    <section className="panel preview-routes" aria-label={tr('请求预览')}>
      <h3>
        <Network size={17} />
        {tr('请求预览')}
      </h3>
      <div className="endpoint-list">
        {formActions(draft).map((a) => {
          const Icon = operationIcon(a);
          const op = getOperation(draft.profile, a);
          const url = routePreview(draft.profile, a, base);
          return (
            <div className="endpoint" key={a}>
              <span className="route-pin">
                <Icon size={15} />
              </span>
              <strong>{formLabel(draft, a)}</strong>
              <span className="http-method">POST</span>
              <code>{url || `…/${op?.path || routes[a][2]}`}</code>
              {(a === 'image_to_image' || a === 'edit') && op && (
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
function initial(doc: Document | null, selected?: string) {
  if (!doc) return createDraft(null);
  return editDraft(doc, selected && Object.hasOwn(doc.profiles, selected) ? selected : doc.default);
}
export function VisualProfiles({
  data,
  save,
  onTest,
  sharedSave,
  presets,
  dirty,
  onDirty,
  saving,
  setSaving,
}: {
  data: State;
  save: Save;
  onTest: (name: string) => void;
  sharedSave?: { from: string; to: string };
  presets: Record<string, Profile>;
  dirty: boolean;
  onDirty: (value: boolean) => void;
  saving: boolean;
  setSaving: (value: boolean) => void;
}) {
  const [base, setBase] = useState(data);
  const [draft, setDraft] = useState(() => initial(data.config));
  const [json, setJson] = useState<string>();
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
    setJson(undefined);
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
    if (!stale) return;
    if (dirty && sharedSave?.from === base.revision && sharedSave.to === data.revision) setBase(data);
    else if (!dirty) load(data, original, tr('已读取更新后的配置。'));
  }, [data, dirty, stale, original, sharedSave, base.revision]);
  async function performSubmit(remove: boolean, confirm_history = false, confirmedAddress = false) {
    setMessage('');
    setError('');
    try {
      const next =
        remove && cfg && original
          ? removeProfile(cfg, original)
          : json !== undefined && cfg && original
            ? replaceProfile(cfg, original, json)
            : saveDraft(cfg, draft);
      const name = draft.name.trim();
      const edited = next?.profiles[name];
      if (
        !remove &&
        !confirmedAddress &&
        previous?.auth?.key_env &&
        previous.auth.key_env === edited?.auth?.key_env &&
        previous.base_url.replace(/\/+$/, '') !== edited?.base_url.replace(/\/+$/, '')
      ) {
        setConfirm({
          title: tr('更改基础地址'),
          message: tr('基础地址已更改。后续调用将向新地址发送原环境变量对应的密钥，确认更改？'),
          confirmLabel: tr('确认更改'),
          onConfirm: () => void performSubmit(false, false, true),
        });
        return;
      }
      if (!remove && !confirm_history) {
        const confirmation = saveConfirmation(
          cfg,
          next,
          () => void performSubmit(false, true, confirmedAddress),
          data.history_may_exist,
        );
        if (confirmation) {
          setConfirm(confirmation);
          return;
        }
      }
      const value = remove || json !== undefined ? '' : (secret.current?.value.trim() ?? '');
      if (value && !data.credential_input) throw Error(tr('请重启本地控制台以启用系统凭据库写入。'));
      if (value && !/^[!-~]{1,4096}$/.test(value))
        throw Error(tr('API Key 含空格或无效字符，请只粘贴密钥本身。'));
      setSaving(true);
      const updated = await save(next, base.revision, {
        credential: value ? { profile: name, secret: value } : undefined,
        remove: next === null ? original : undefined,
        confirm_history,
      });
      const configured = updated.models.some((m) => m.profile === name && m.configured);
      const status = remove
        ? tr('已删除 {}。', original)
        : tr(
            '已保存 {}。{}',
            name,
            configured ? tr('下次调用即生效。') : tr('尚未找到凭据，请补充密钥或检查环境变量。'),
          );
      load(updated, remove ? undefined : name, status);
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
    void performSubmit(false);
  }
  function select(next: Draft) {
    guard(() => {
      reset(next);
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
          {json !== undefined ? (
            <div className="editor-panel profile-json">
              <div className="provider-head">
                <h2>
                  <CodeXml size={18} />
                  {tr('接口 JSON')} · {original}
                </h2>
                <button type="button" className="secondary" onClick={() => select(initial(cfg, original))}>
                  {tr('返回表单')}
                </button>
              </div>
              <p className="field-help">{tr('只编辑当前接口。请勿写入密钥，其他接口和系统设置将保留。')}</p>
              <textarea
                aria-label={tr('当前接口 JSON')}
                spellCheck={false}
                autoCapitalize="off"
                value={json}
                onChange={(e) => {
                  setJson(e.target.value);
                  onDirty(true);
                  setError('');
                  setMessage('');
                }}
              />
            </div>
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
                <Capabilities draft={draft} change={change} confirm={setConfirm} />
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
            <button className="primary" type="submit" disabled={saving || stale || (!dirty && !!original)}>
              <Check size={16} />
              {saving ? tr('保存中…') : tr('保存接口')}
            </button>
            <button
              className="secondary"
              type="button"
              disabled={saving}
              onClick={() => {
                guard(() => load(data, original));
              }}
            >
              {stale
                ? tr('还原当前配置')
                : json !== undefined || (!original && cfg)
                  ? tr('取消')
                  : tr('重置')}
            </button>
            {dirty && <small>{tr('未保存')}</small>}
            {original && previous && json === undefined && (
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
            {original && json === undefined && (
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
                    aria-pressed={original === name}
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
              {original && previous && (
                <div className="profile-tools">
                  <button
                    type="button"
                    className="route-default"
                    disabled={saving || stale}
                    onClick={() => onTest(original)}
                  >
                    <FlaskConical size={16} />
                    {tr('测试此接口')}
                    <ChevronRight size={15} />
                  </button>
                  <button
                    type="button"
                    className="route-default"
                    disabled={saving || stale}
                    aria-pressed={json !== undefined}
                    onClick={() =>
                      guard(() => {
                        reset(initial(cfg, original));
                        if (json === undefined) setJson(JSON.stringify(previous, null, 2));
                      })
                    }
                  >
                    <CodeXml size={16} />
                    {tr('接口 JSON')}
                    <ChevronRight size={15} />
                  </button>
                </div>
              )}
            </>
          ) : (
            <p className="empty-profiles">
              {tr('保存第一个接口后，可在这里切换服务商、编辑配置或添加更多接口。')}
            </p>
          )}
        </section>
        {json === undefined && <RequestPreview draft={draft} base={effectiveBase} />}
      </aside>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(undefined)} />
    </div>
  );
}
