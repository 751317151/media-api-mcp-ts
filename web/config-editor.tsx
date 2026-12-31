import { Layers3 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ConfirmRequest } from './confirm.js';
import { tr } from './i18n.js';
import type { Document, Profile } from './profile.js';
import { saveConfirmation } from './restore.js';
import { CodeSlots, editorDefault, type Save, type State } from './ui.js';

export function ConfigEditor({
  data,
  save,
  saving,
  setSaving,
  templates,
  initialPreset,
  setConfirm,
  onDirty,
}: {
  data: State;
  save: Save;
  saving: boolean;
  setSaving: (v: boolean) => void;
  templates: Record<string, Profile>;
  initialPreset: string;
  setConfirm: (value: ConfirmRequest) => void;
  onDirty: (v: boolean) => void;
}) {
  const [selection, setPreset] = useState<string>();
  const preset = selection ?? initialPreset;
  const [text, setText] = useState(data.config ? JSON.stringify(data.config, null, 2) : '');
  const [rev, setRev] = useState(data.revision);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  function previewPreset() {
    setError('');
    setMessage('');
    try {
      const base: Document = JSON.parse(text);
      const existing = base.profiles[preset];
      const update = templates[preset];
      if (!existing || !update || existing.base_url !== update.base_url) {
        setError(tr('更新需要同名、同地址的已接入预设。其他接口请使用添加到草稿。'));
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
        setMessage(tr('没有可补充的预设字段。已有字段和模板保持原样。'));
        return;
      }
      setConfirm({
        title: tr('预览预设更新'),
        message: tr(
          '将为 {} 补充 {}。可能启用新的能力。已有字段、地址和认证保持原样。填入草稿？',
          preset,
          changes.join('、'),
        ),
        confirmLabel: tr('填入草稿'),
        onConfirm: () => {
          base.profiles[preset] = next;
          setText(JSON.stringify(base, null, 2));
          setMessage(tr('已补充预设字段。请核对草稿后保存。'));
        },
      });
    } catch {
      setError(tr('请先检查草稿中的 JSON 和接口名称。'));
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
        setError(tr('配置 {} 已存在，未覆盖。', preset));
        return;
      }
      const profile = templates[preset];
      if (!profile) return;
      base.profiles[preset] = profile;
      setText(JSON.stringify(base, null, 2));
      setMessage(tr('已添加 {} 到草稿。请核对模型和密钥环境变量后保存。', preset));
    } catch {
      setError(tr('请先修复草稿中的 JSON 和 profiles 对象。'));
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
      setMessage(tr('已读取更新后的配置。'));
      setError('');
    }
  }, [dirty, stale, source, data.revision]);
  useEffect(() => onDirty(dirty), [onDirty, dirty]);
  function submit() {
    setError('');
    setMessage('');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setError(tr('JSON 格式有误。请检查引号、括号和逗号。'));
      return;
    }
    const confirmation = saveConfirmation(
      data.config,
      parsed,
      () => void saveJson(parsed, true),
      data.history_may_exist,
    );
    if (confirmation) setConfirm(confirmation);
    else void saveJson(parsed);
  }
  async function saveJson(parsed: unknown, confirm_history = false) {
    setSaving(true);
    try {
      const state = await save(parsed, rev, { confirm_history });
      setText(JSON.stringify(state.config, null, 2));
      setBaseline(JSON.stringify(state.config, null, 2));
      setRev(state.revision);
      setMessage(tr('配置已保存。下次工具调用会读取新配置。'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="editor-layout">
      <section className="panel editor-panel">
        <div className="editor-top">
          <div>
            <p className="eyebrow">LOCAL CONFIG</p>
            <h2>{tr('配置文件')}</h2>
          </div>
          <button
            type="button"
            className="secondary"
            disabled={saving}
            onClick={() => {
              const load = () => {
                setText(editorDefault);
                setMessage(tr('已载入示例。请替换地址和模型后保存。'));
                setError('');
              };
              if (dirty)
                setConfirm({
                  title: tr('载入示例'),
                  message: tr('载入示例将替换当前草稿，是否继续？'),
                  confirmLabel: tr('载入示例'),
                  onConfirm: load,
                });
              else load();
            }}
          >
            {tr('载入示例')}
          </button>
        </div>
        <p className="field-help">{tr('整份配置包含所有接口和通用设置。请勿将密钥写入 JSON。')}</p>
        <label className="sr-only" htmlFor="config-json">
          {tr('完整配置 JSON')}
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
          placeholder={tr('载入示例，或粘贴现有配置')}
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
            {saving ? tr('保存中…') : tr('校验并保存')}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={saving}
            onClick={() => {
              const reset = () => {
                setText(source);
                setBaseline(source);
                setRev(data.revision);
                setMessage('');
                setError('');
              };
              if (dirty)
                setConfirm({
                  title: tr('还原当前配置'),
                  message: tr('放弃草稿并加载已保存的配置？'),
                  confirmLabel: tr('还原当前配置'),
                  onConfirm: reset,
                });
              else reset();
            }}
          >
            {tr('还原当前配置')}
          </button>
          {dirty && <small>{tr('有未保存的更改')}</small>}
        </div>
        {dirty && stale && (
          <p className="notice error" role="alert">
            {tr('磁盘配置已变化，草稿已保留。请复制需要的修改，再点击“还原当前配置”载入磁盘版本后合并。')}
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
        <h2>{tr('服务商预设')}</h2>
        <div className="preset-box">
          <select
            aria-label={tr('服务商预设')}
            value={preset}
            disabled={saving || !preset}
            onChange={(e) => setPreset(e.target.value)}
          >
            {Object.keys(templates).map((key) => (
              <option key={key} value={key}>
                {{
                  openai: tr('OpenAI · 图片'),
                  mengma: tr('梦马 · 图片'),
                  gemini: tr('Gemini · 图片'),
                  flux: tr('FLUX · 图片'),
                  runway: tr('Runway · 视频'),
                  elevenlabs: tr('ElevenLabs · 音频'),
                }[key] ?? key}
              </option>
            ))}
          </select>
          <button type="button" className="secondary" disabled={saving || !preset} onClick={addPreset}>
            {tr('添加到草稿')}
          </button>
          <button
            className="secondary"
            type="button"
            disabled={saving || !preset || !text.trim()}
            onClick={previewPreset}
          >
            {tr('预览预设更新')}
          </button>
        </div>
        <p>
          <CodeSlots
            text={tr(
              '预设仅通过本地模拟测试。更新仅补充缺失的能力和组级字段，已有操作模板需要手动比较。预设会保留已有接口。多个模型支持同一能力时，可在 {} 中指定首选接口。',
            )}
            codes={['defaults']}
          />
        </p>
        <h2>{tr('自定义接口')}</h2>
        <ol>
          <li>
            <CodeSlots text={tr('在 {} 下添加一个名称，填入 API 地址和认证方式。')} codes={['profiles']} />
          </li>
          <li>
            <CodeSlots
              text={tr('在 {}、{} 或 {} 中声明模型和操作。')}
              codes={['images', 'videos', 'audio']}
            />
          </li>
          <li>
            <CodeSlots
              text={tr('设置 {}，或删除该字段后在终端运行 {}。')}
              codes={['auth.key_env', 'set-key']}
            />
          </li>
        </ol>
        <p>
          <CodeSlots
            text={tr('同一份配置也可以从 Python 版复制过来。可以用 {} 离线核对凭据。')}
            codes={['doctor']}
          />
        </p>
      </aside>
    </div>
  );
}
