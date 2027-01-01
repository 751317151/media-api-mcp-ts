import { Check, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { MAX_HISTORY_DAYS } from '../src/core/limits.js';
import type { ConfirmRequest } from './confirm.js';
import { Field } from './fields.js';
import { tr } from './i18n.js';
import { actions, type Document, labels, providers } from './profile.js';
import { saveConfirmation } from './restore.js';
import type { Save, State } from './ui.js';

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
      <h2>{tr('通用设置')}</h2>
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
          max={MAX_HISTORY_DAYS}
          placeholder={tr('默认 30')}
          value={value.history_days}
          set={(v) => change({ ...value, history_days: v ? Number(v) : undefined })}
        />
        <p className="field-help wide">
          {tr(
            '图片提示词受保护地保存在本机，保留期与提交历史相同。保存为 0 会清除该配置下所有项目的提交历史、图片提示词和素材关联。项目文件、回执、预算和请求去重记录保留。',
          )}
        </p>
        <h3 className="wide">{tr('输出目录')}</h3>
        <Field
          label={tr('图片目录')}
          value={value.output}
          placeholder="art_source/images"
          set={(v) => change({ ...value, output: v || undefined })}
        />
        {(['video', 'audio'] as const).map((kind) => (
          <Field
            key={kind}
            label={kind === 'video' ? tr('视频目录') : tr('音频目录')}
            value={value.outputs?.[kind]}
            placeholder={kind === 'video' ? 'art_source/videos' : 'art_source/audio'}
            set={(v) => {
              const outputs = { ...value.outputs };
              if (v) outputs[kind] = v;
              else delete outputs[kind];
              change({ ...value, outputs: Object.keys(outputs).length ? outputs : undefined });
            }}
          />
        ))}
        <p className="field-help wide">
          {tr('填写相对项目根目录的路径。留空使用默认目录，修改后不会移动已有文件。')}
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

// 两个设置页各自维护草稿。只把本页字段合并到最新配置，不回写其他页面的旧值。
function fields(config: Document, routing: boolean) {
  const { max_concurrency, history_days, output, outputs, budget, defaults } = config;
  return routing
    ? { default: config.default, defaults }
    : { max_concurrency, history_days, output, outputs, budget };
}
function snapshot(config: Document | null, routing: boolean) {
  if (!config) return '';
  return JSON.stringify([fields(config, routing), routing ? config.profiles : undefined]);
}
export function SettingsForm({
  data,
  routing,
  save,
  saving,
  setSaving,
  onDirty,
  onConfig,
  ask,
}: {
  data: State;
  routing: boolean;
  save: Save;
  saving: boolean;
  setSaving: (v: boolean) => void;
  onDirty: (v: boolean) => void;
  onConfig: () => void;
  ask: (value: ConfirmRequest) => void;
}) {
  const [draft, setDraft] = useState<{ base: string; value: Document }>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<string>();
  const config = draft?.value ?? data.config;
  const stale = !!draft && draft.base !== snapshot(data.config, routing);
  if (!config)
    return (
      <div className="empty">
        <p>{tr('保存第一个接口后即可设置通用选项与默认路由，也可以先从 WebDAV 拉取配置。')}</p>
        <button className="secondary" type="button" onClick={onConfig}>
          <Settings2 size={16} />
          {tr('去配置接口')}
        </button>
      </div>
    );
  function change(value?: Document) {
    const base = draft?.base ?? snapshot(data.config, routing);
    const next = value && snapshot(value, routing) !== base ? { base, value } : undefined;
    setDraft(next);
    onDirty(!!next);
    setError('');
    setSaved(undefined);
  }
  function submit() {
    if (!draft || !data.config || stale || saving) return;
    const next = { ...data.config, ...fields(draft.value, routing) };
    async function commit(confirm_history = false) {
      setSaving(true);
      setError('');
      try {
        const result = await save(next, data.revision, { confirm_history });
        change();
        setSaved(result.revision);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setSaving(false);
      }
    }
    const confirmation = saveConfirmation(
      data.config,
      next,
      () => void commit(true),
      data.history_may_exist,
    );
    if (confirmation) ask(confirmation);
    else void commit();
  }
  const Fields = routing ? Routing : SystemSettings;
  return (
    <form
      className="panel settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <fieldset disabled={saving} className="form-content">
        <Fields value={config} change={change} />
        <div className="button-row settings-actions">
          <button className="primary" disabled={stale || !draft} type="submit">
            <Check size={16} />
            {routing ? tr('保存路由') : tr('保存设置')}
          </button>
          <button
            className="secondary"
            disabled={!draft}
            type="button"
            onClick={() =>
              ask({
                title: tr('放弃未保存的修改'),
                message: tr('放弃当前表单中未保存的修改？'),
                confirmLabel: tr('放弃修改'),
                onConfirm: () => change(),
              })
            }
          >
            {tr('重置')}
          </button>
          {draft && <small>{tr('有未保存的更改')}</small>}
        </div>
        {stale && (
          <p role="alert" className="notice error">
            {tr('这些设置已变化，草稿已保留。请记录修改后重置表单。')}
          </p>
        )}
        {error && !stale && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        {saved === data.revision && (
          <p className="notice" role="status">
            {routing ? tr('默认路由已保存。') : tr('系统设置已保存。')}
          </p>
        )}
      </fieldset>
    </form>
  );
}
