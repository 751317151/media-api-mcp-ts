import { Check, ChevronDown, ListFilter, LoaderCircle, RefreshCw, Search, X } from 'lucide-react';
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import type { Action } from '../src/core/config.js';
import { pathModelPattern, validBase, validName } from '../src/core/routes.js';
import { request } from './api.js';
import { tr } from './i18n.js';
import { type Draft, formActions, formLabel, getOperation, updateDraftOperation } from './profile.js';

type Catalog = { models: string[]; partial: boolean };
type Target = 'default' | Action | `other-${Action}`;
const Choose = createContext<((target: Target) => void) | null>(null);
const splitIds = (value: string) =>
  value
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);

export function ModelField({
  label,
  target,
  value,
  placeholder,
  set,
}: {
  label: string;
  target: Target;
  value?: string;
  placeholder: string;
  set: (value: string) => void;
}) {
  const choose = useContext(Choose);
  const id = useId();
  const multiple = target.startsWith('other-');
  // Keep trailing commas while typing, and display external changes made by the picker.
  const [raw, setRaw] = useState('');
  const displayed = multiple && splitIds(raw).join(', ') === value ? raw : (value ?? '');
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="model-input">
        <input
          id={id}
          aria-label={label}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          placeholder={placeholder}
          maxLength={multiple ? undefined : 256}
          value={displayed}
          onChange={(event) => {
            if (multiple) setRaw(event.target.value);
            set(event.target.value);
          }}
        />
        {choose && (
          <button
            type="button"
            aria-label={tr('选择{}', label)}
            aria-haspopup="dialog"
            title={tr('从已获取的模型中选择')}
            onClick={() => choose(target)}
          >
            <ChevronDown size={17} />
          </button>
        )}
      </div>
    </div>
  );
}

function Picker({
  catalog,
  draft,
  change,
  initial,
  close,
}: {
  catalog: Catalog;
  draft: Draft;
  change: (draft: Draft) => void;
  initial: Target;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState(initial);
  const list = useRef<HTMLDivElement>(null);
  const { profile } = draft;
  const active = formActions(draft);
  const multiple = target.startsWith('other-');
  const action = target === 'default' ? undefined : (target.replace(/^other-/, '') as Action);
  const op = action && getOperation(profile, action);
  const current = action ? op?.model : profile.model;
  const others = op?.models ?? [];
  const needle = query.trim().toLowerCase();
  const matched = catalog.models.filter((id) => id.toLowerCase().includes(needle));
  const usedInPath = op
    ? op.path.includes('{model}')
    : active.some((a) => {
        const operation = getOperation(profile, a);
        return !operation?.model && operation?.path.includes('{model}');
      });
  const overrides = active.filter((a) => getOperation(profile, a)?.model).map((a) => formLabel(draft, a));
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    search.current?.focus();
    return () => node?.close();
  }, []);
  function pick(model: string) {
    if (!action) {
      if (model !== current) change({ ...draft, profile: { ...profile, model } });
    } else if (multiple) {
      const models = others.includes(model) ? others.filter((v) => v !== model) : [...others, model];
      change(updateDraftOperation(draft, action, { models: models.length ? models : undefined }));
      return;
    } else if (model !== (current ?? ''))
      change(updateDraftOperation(draft, action, { model: model || undefined }));
    dialog.current?.close();
  }
  return (
    <dialog ref={dialog} className="model-dialog" aria-label={tr('选择模型')} onClose={close}>
      <div className="dialog-title">
        <div>
          <h2>{tr('选择模型')}</h2>
          <p>
            {draft.name} ·{' '}
            {catalog.partial ? tr('仅显示部分模型') : tr('共 {} 个模型', catalog.models.length)}
          </p>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={tr('关闭模型列表')}
          onClick={() => dialog.current?.close()}
        >
          <X size={18} />
        </button>
      </div>
      <div className="model-tools">
        <div className="model-search">
          <Search size={16} />
          <input
            ref={search}
            type="search"
            aria-label={tr('搜索模型')}
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder={tr('搜索模型 ID')}
            onChange={(e) => {
              setQuery(e.target.value);
              list.current?.scrollTo(0, 0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' || e.key === 'ArrowDown') {
                e.preventDefault();
                const first = list.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
                if (e.key === 'Enter' && query.trim() && matched.length === 1) first?.click();
                else first?.focus();
              }
            }}
          />
        </div>
        <label className="model-target">
          {tr('填入')}
          <select
            aria-label={tr('填入位置')}
            value={target}
            onChange={(e) => setTarget(e.target.value as Target)}
          >
            <option value="default">{tr('默认模型 ID')}</option>
            {active.map((a) => (
              <option key={a} value={a}>
                {tr('{}模型', formLabel(draft, a))}
              </option>
            ))}
            {active.map((a) => (
              <option key={a} value={`other-${a}`}>
                {formLabel(draft, a)} {tr('· 其他模型')}
              </option>
            ))}
          </select>
        </label>
      </div>
      {action && !multiple && (
        <button
          type="button"
          className="inherit-model"
          disabled={!!usedInPath && !pathModelPattern.test(profile.model || '')}
          onClick={() => pick('')}
        >
          {current ? tr('改用默认模型') : tr('已沿用默认模型')} <code>{profile.model || tr('未设置')}</code>
        </button>
      )}
      <div className="model-rows" ref={list}>
        {matched.map((id) => {
          const selected = multiple ? others.includes(id) : current === id;
          const incompatible = (multiple && /[,，]/.test(id)) || (usedInPath && !pathModelPattern.test(id));
          const full = multiple && others.length >= 128 && !selected;
          return (
            <button
              type="button"
              key={id}
              disabled={incompatible || full}
              aria-pressed={selected}
              aria-label={id}
              onClick={() => pick(id)}
              onKeyDown={(event) => {
                if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                event.preventDefault();
                const rows = Array.from(
                  list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
                );
                const next = rows.indexOf(event.currentTarget) + (event.key === 'ArrowUp' ? -1 : 1);
                if (next < 0) search.current?.focus();
                else rows[next]?.focus();
              }}
            >
              <code>{id}</code>
              {selected ? (
                <Check size={16} />
              ) : incompatible ? (
                <small>{tr('格式不适用')}</small>
              ) : (
                <span>{multiple ? tr('添加') : tr('选用')}</span>
              )}
            </button>
          );
        })}
        {!matched.length && (
          <p className="no-matches" role="status">
            {tr('没有匹配的模型，请换个关键词。')}
          </p>
        )}
      </div>
      <div className="model-footer">
        <span>
          {multiple
            ? tr('已选 {} / 128，点击模型可添加或移除。', others.length)
            : !action && overrides.length
              ? tr('{}已单独指定模型。可在上方切换填入位置。', overrides.join('、'))
              : tr('按服务商支持的能力选用模型，保存接口后生效。')}
        </span>
        {multiple && (
          <button type="button" className="primary" onClick={() => dialog.current?.close()}>
            {tr('完成')}
          </button>
        )}
      </div>
    </dialog>
  );
}

export function ModelCatalog({
  draft,
  change,
  base,
  revision,
  stale,
  secret,
  secretVersion,
  children,
}: {
  draft: Draft;
  change: (draft: Draft) => void;
  base: string;
  revision: string;
  stale: boolean;
  secret: RefObject<HTMLInputElement | null>;
  secretVersion: number;
  children: ReactNode;
}) {
  const { profile, name } = draft;
  const [catalog, setCatalog] = useState<Catalog>();
  const [target, setTarget] = useState<Target>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const connection = JSON.stringify([
    name,
    base,
    profile.auth,
    profile.headers,
    revision,
    stale,
    secretVersion,
  ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset only on a connection change, not when choosing a model.
  useEffect(() => {
    setTarget(undefined);
    setCatalog(undefined);
    setError('');
    setBusy(false);
    return () => pending.current?.abort();
  }, [connection]);
  async function load() {
    setError('');
    const key = secret.current?.value.trim();
    if (!validName(name.trim())) return setError(tr('请填写有效的接口名称。'));
    if (!validBase(base)) return setError(tr('请填写有效的 API 基础地址，远程接口需使用 HTTPS。'));
    if (key && !/^[!-~]{1,4096}$/.test(key)) return setError(tr('请检查 API Key，密钥中不能包含空格。'));
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const response = await request('/api/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        // 服务端读取模型列表最多等待 20 秒，这里留出余量。
        timeoutMs: 35_000,
        body: JSON.stringify({
          name: name.trim(),
          revision,
          base_url: base,
          auth: profile.auth,
          headers: profile.headers,
          secret: key || undefined,
        }),
      });
      const result: Catalog = await response.json();
      if (controller.signal.aborted) return;
      if (!result.models.length) {
        setCatalog(undefined);
        setError(tr('服务商没有返回可用模型，请检查权限或手动填写模型 ID。'));
        return;
      }
      setCatalog(result);
      // Don't interrupt another console page if the user navigated while waiting.
      if (trigger.current?.getClientRects().length) setTarget('default');
    } catch (e) {
      if (!controller.signal.aborted)
        setError(
          e instanceof TypeError ? tr('无法连接本地控制台，请检查服务状态。') : (e as Error).message,
        );
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <Choose.Provider value={catalog && !busy ? setTarget : null}>
      <div className="model-controls">
        <ModelField
          label={tr('默认模型 ID')}
          target="default"
          value={profile.model}
          set={(model) => change({ ...draft, profile: { ...profile, model } })}
          placeholder={tr('输入或选择模型 ID')}
        />
        <button
          ref={trigger}
          type="button"
          className="secondary load-models"
          disabled={stale || busy}
          aria-haspopup="dialog"
          onClick={() => void load()}
        >
          {busy ? (
            <LoaderCircle className="spin" size={16} />
          ) : catalog ? (
            <RefreshCw size={15} />
          ) : (
            <ListFilter size={16} />
          )}
          {busy ? tr('获取中…') : catalog ? tr('刷新模型') : tr('获取模型')}
        </button>
      </div>
      {error ? (
        <p className="model-message failure" role="alert">
          {error}
        </p>
      ) : (
        <p className="model-message" role="status">
          {busy
            ? tr('正在向当前接口查询模型列表…')
            : catalog
              ? tr(
                  '已获取 {} 个模型{}，可在各模型栏中选择。',
                  catalog.models.length,
                  catalog.partial ? tr('（部分）') : '',
                )
              : tr('只查询模型列表，不会创建生成任务。也可手动填写模型 ID。')}
        </p>
      )}
      {children}
      {target && catalog && (
        <Picker
          initial={target}
          draft={draft}
          change={change}
          catalog={catalog}
          close={() => setTarget(undefined)}
        />
      )}
    </Choose.Provider>
  );
}
