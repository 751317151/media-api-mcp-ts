import { CloudDownload, CloudUpload, CodeXml, FlaskConical, Layers3, Settings2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { HistoryConfirmation, request } from './api.js';
import { ConfirmDialog, type ConfirmRequest } from './confirm.js';
import { tr } from './i18n.js';
import type { Document, Profile } from './profile.js';
import {
  historyChange,
  type Restore,
  RestoreButton,
  type RestoreInput,
  saveConfirmation,
  savedDays,
} from './restore.js';
import { CodeSlots, editorDefault, Heading, type Save, type State, type WebDavStatus } from './ui.js';
import { VisualProfiles } from './visual.js';

export type WebDavAction = (
  action: 'push' | 'pull',
  revision: string,
  force?: boolean,
  confirmHistory?: string,
) => Promise<State>;

export function Configure({
  data,
  save,
  restore,
  webdav,
  testing,
  onTest,
}: {
  data: State;
  save: Save;
  restore: Restore;
  webdav: WebDavAction;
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
  const [confirm, setConfirm] = useState<ConfirmRequest>();
  const [webdavState, setWebdavState] = useState<WebDavStatus>();
  const [webdavTick, setWebdavTick] = useState(0);
  const [webdavBusy, setWebdavBusy] = useState(false);
  const [webdavNotice, setWebdavNotice] = useState<{ text: string; error?: boolean }>();
  const lastSync = useRef<WebDavStatus | undefined>(undefined);
  const [visualKey, setVisualKey] = useState(0);
  // 读取 WebDAV 状态（未配置时服务端直接返回 configured:false，不会发起网络请求）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 配置修订号或手动刷新时重新读取远端状态。
  useEffect(() => {
    if (webdavBusy) return;
    if (data.webdav && data.webdav !== lastSync.current) {
      lastSync.current = data.webdav;
      setWebdavState(data.webdav);
      return;
    }
    const abort = new AbortController();
    void request('/api/webdav', { signal: abort.signal, timeoutMs: 35_000 })
      .then((r) => r.json())
      .then((status: WebDavStatus) => {
        if (!abort.signal.aborted) setWebdavState(status);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setWebdavState({ configured: false, error: (e as Error).message });
      });
    return () => abort.abort();
  }, [data.revision, data.webdav, webdavTick, webdavBusy]);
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
  useEffect(() => {
    if (!dirty && !formDirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, formDirty]);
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
  function applyMode(next: 'form' | 'json') {
    setText(source);
    setBaseline(source);
    setRev(data.revision);
    setMessage('');
    setError('');
    setFormDirty(false);
    setMode(next);
  }
  function switchMode(next: 'form' | 'json') {
    if (saving) return;
    onTest(false);
    if (next === mode) return;
    if (dirty || formDirty) {
      setConfirm({
        title: tr('切换编辑方式'),
        message: tr('切换编辑方式会放弃未保存的草稿，是否继续？'),
        confirmLabel: tr('放弃草稿并切换'),
        onConfirm: () => applyMode(next),
      });
      return;
    }
    applyMode(next);
  }
  // 从上一份备份恢复配置，成功后同步编辑器与修订号。
  async function restoreBackup(input: RestoreInput) {
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const next = await restore(input);
      setText(JSON.stringify(next.config, null, 2));
      setBaseline(JSON.stringify(next.config, null, 2));
      setRev(next.revision);
      setFormDirty(false);
      setMessage(tr('已从备份恢复配置。'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  // 上传只读取保存过的文件。包括上传期间的编辑，只有确认拉取才放弃草稿。
  async function runWebdav(action: 'push' | 'pull', force = false, confirmHistory?: string) {
    setWebdavBusy(true);
    if (action === 'pull') setSaving(true);
    setWebdavNotice(undefined);
    setError('');
    setMessage('');
    try {
      const next = await webdav(action, rev, force, confirmHistory);
      if (action === 'pull') {
        setText(JSON.stringify(next.config, null, 2));
        setBaseline(JSON.stringify(next.config, null, 2));
        setRev(next.revision);
        setFormDirty(false);
        setVisualKey((n) => n + 1);
      }
      setWebdavNotice({
        text: action === 'push' ? tr('已上传配置到 WebDAV。') : tr('已从 WebDAV 拉取配置。'),
      });
    } catch (e) {
      const failure = e as Error & { code?: string };
      if (action === 'pull' && e instanceof HistoryConfirmation) {
        setConfirm({
          title: tr('从 WebDAV 拉取'),
          message:
            historyChange(savedDays(data.config), e.days).message +
            (dirty || formDirty ? tr('未保存的草稿会被放弃。') : ''),
          confirmLabel: tr('拉取并确认清理'),
          danger: true,
          onConfirm: () => void runWebdav('pull', false, e.confirmation),
        });
      } else if (action === 'push' && failure.code === 'webdav_conflict') {
        setWebdavState((current) => (current ? { ...current, synced: false } : current));
        setConfirm({
          title: tr('远端配置已变化'),
          message: tr('远端版本无法核实或已被其他设备修改。强制上传会覆盖远端配置，是否继续？'),
          confirmLabel: tr('强制上传'),
          danger: true,
          onConfirm: () => {
            void runWebdav('push', true);
          },
        });
      } else {
        setWebdavNotice({ text: failure.message, error: true });
      }
    } finally {
      setWebdavBusy(false);
      if (action === 'pull') setSaving(false);
    }
  }
  function confirmWebdav(action: 'push' | 'pull') {
    const status = webdavState;
    if (!status?.configured) return;
    const target = `${status.url ?? ''}/${status.path ?? ''}`;
    if (action === 'push') {
      setConfirm({
        title: tr('上传到 WebDAV'),
        message:
          tr('将把当前已保存的本地配置上传到 {}。', target) +
          (dirty || formDirty ? tr('未保存的草稿不会上传。') : ''),
        confirmLabel: tr('上传'),
        onConfirm: () => {
          void runWebdav('push');
        },
      });
      return;
    }
    setConfirm({
      title: tr('从 WebDAV 拉取'),
      message:
        tr('将从 {} 拉取配置并覆盖本地文件。拉取前会保留当前配置的 .bak 备份。', target) +
        (dirty || formDirty ? tr('未保存的草稿会被放弃。') : ''),
      confirmLabel: tr('拉取'),
      danger: true,
      onConfirm: () => {
        void runWebdav('pull');
      },
    });
  }
  return (
    <>
      <Heading
        overline="WORKSPACE / CONFIGURATION"
        title={tr('接口配置')}
        action={
          <fieldset className="mode-switch" aria-label={tr('配置方式')}>
            <button
              type="button"
              disabled={saving}
              aria-pressed={!testing && mode === 'form'}
              onClick={() => switchMode('form')}
            >
              <Settings2 size={15} />
              {tr('表单配置')}
            </button>
            <button
              type="button"
              disabled={saving}
              aria-pressed={!testing && mode === 'json'}
              onClick={() => switchMode('json')}
            >
              <CodeXml size={16} />
              {tr('高级 JSON')}
            </button>
            <button type="button" disabled={saving} aria-pressed={testing} onClick={() => onTest(true)}>
              <FlaskConical size={15} />
              {tr('测试接口')}
            </button>
          </fieldset>
        }
      >
        {testing
          ? tr('仅测试已保存的配置。AI 可通过 MCP 直接传入素材，无需在此手动操作。')
          : mode === 'form'
            ? tr('选择服务商预设，或填写第三方 API 的地址、模型和凭据。')
            : tr('手动调整请求模板、参数和默认路由。请勿将密钥写入 JSON。')}
      </Heading>
      <div hidden={testing}>
        <ConfirmDialog request={confirm} onClose={() => setConfirm(undefined)} />
        {presetError && (
          <p className="notice error" role="alert">
            {tr('无法读取预设，仍可配置自定义接口。')}
          </p>
        )}
        {mode === 'form' ? (
          <VisualProfiles
            key={visualKey}
            data={data}
            presets={templates}
            save={save}
            restore={restore}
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
              <p className="config-path">
                <code>{data.config_path}</code>
              </p>
              <label className="sr-only" htmlFor="config-json">
                {tr('接口配置 JSON')}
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
                <RestoreButton
                  data={data}
                  dirty={dirty}
                  disabled={saving || stale || webdavBusy}
                  ask={setConfirm}
                  onConfirm={restoreBackup}
                />
                {dirty && <small>{tr('有未保存的更改')}</small>}
              </div>
              {dirty && stale && (
                <p className="notice error" role="alert">
                  {tr(
                    '磁盘配置已变化，草稿已保留。请复制需要的修改，再点击“还原当前配置”载入磁盘版本后合并。',
                  )}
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
                <button
                  type="button"
                  className="secondary"
                  disabled={saving || !preset}
                  onClick={addPreset}
                >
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
                  <CodeSlots
                    text={tr('在 {} 下添加一个名称，填入 API 地址和认证方式。')}
                    codes={['profiles']}
                  />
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
        )}
        <section className="panel webdav-panel" aria-label={tr('WebDAV 同步')}>
          <div className="webdav-head">
            <div>
              <p className="eyebrow">WEBDAV SYNC</p>
              <h2>{tr('WebDAV 同步')}</h2>
            </div>
            {webdavState?.configured && (
              <div className="button-row">
                <button
                  type="button"
                  className="secondary"
                  disabled={saving || webdavBusy || stale || !webdavState}
                  onClick={() => confirmWebdav('push')}
                >
                  <CloudUpload size={16} />
                  {tr('上传到 WebDAV')}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={saving || webdavBusy || stale || !webdavState}
                  onClick={() => confirmWebdav('pull')}
                >
                  <CloudDownload size={16} />
                  {tr('从 WebDAV 拉取')}
                </button>
              </div>
            )}
          </div>
          {webdavNotice && (
            <p
              className={webdavNotice.error ? 'notice error' : 'notice'}
              role={webdavNotice.error ? 'alert' : 'status'}
            >
              {webdavNotice.text}
            </p>
          )}
          {webdavState?.error && webdavState.error !== webdavNotice?.text && (
            <p className="notice error" role="alert">
              {webdavState.error}
            </p>
          )}
          {!webdavState ? (
            <p className="field-help">{tr('正在读取 WebDAV 状态…')}</p>
          ) : !webdavState.configured && !webdavState.error ? (
            <p className="field-help">
              {tr(
                '未配置 WebDAV。设置环境变量 MEDIA_API_WEBDAV_URL（以及可选的 MEDIA_API_WEBDAV_USER、MEDIA_API_WEBDAV_PASSWORD、MEDIA_API_WEBDAV_PATH）并重启控制台后，可在此上传或拉取配置，也可使用命令行 webdav 子命令。',
              )}
            </p>
          ) : (
            <div className="webdav-info">
              {webdavState.configured && (
                <p>
                  <code>{`${webdavState.url ?? ''}/${webdavState.path ?? ''}`}</code>
                </p>
              )}
              {!webdavState.error && (
                <p className="field-help">
                  {webdavState.exists
                    ? webdavState.synced
                      ? tr('已与远端同步。')
                      : tr('远端已有配置，尚未与本机同步。')
                    : tr('远端还没有配置文件。')}
                  {typeof webdavState.bytes === 'number' && ` · ${webdavState.bytes} B`}
                </p>
              )}
              <button
                type="button"
                className="secondary"
                disabled={webdavBusy || saving}
                onClick={() => {
                  setWebdavNotice(undefined);
                  setWebdavTick((n) => n + 1);
                }}
              >
                {tr('刷新 WebDAV 状态')}
              </button>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
