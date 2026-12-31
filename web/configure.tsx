import {
  ArchiveRestore,
  Cloud,
  CodeXml,
  FlaskConical,
  Route,
  Settings2,
  SlidersHorizontal,
} from 'lucide-react';
import { Fragment, useEffect, useState } from 'react';
import { request } from './api.js';
import { ConfigEditor } from './config-editor.js';
import { ConfirmDialog, type ConfirmRequest } from './confirm.js';
import { tr } from './i18n.js';
import type { Profile } from './profile.js';
import { type Restore, RestoreButton, type RestoreInput } from './restore.js';
import { SettingsForm } from './settings.js';
import { Heading, type Save, type State, time } from './ui.js';
import { VisualProfiles } from './visual.js';
import { type WebDavAction, WebDavPanel } from './webdav.js';
import type { UnlockAction } from './webdav-unlock.js';
import './settings.css';

type Section = 'general' | 'routing' | 'webdav' | 'backup' | 'json';
export function Configure({
  data,
  save,
  restore,
  webdav,
  openSync,
  unlock,
  autoChanged,
  testing,
  system,
  onTest,
}: {
  data: State;
  save: Save;
  restore: Restore;
  webdav: WebDavAction;
  openSync: number;
  unlock: UnlockAction;
  autoChanged: (revision?: string) => void;
  testing: boolean;
  system: boolean;
  onTest: (active: boolean, name?: string) => void;
}) {
  const [section, setSection] = useState<Section>('general');
  useEffect(() => {
    if (openSync) setSection('webdav');
  }, [openSync]);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const [generalDirty, setGeneralDirty] = useState(false);
  const [routeDirty, setRouteDirty] = useState(false);
  const [jsonDirty, setJsonDirty] = useState(false);
  const [connectionDirty, setConnectionDirty] = useState(false);
  const [sharedSave, setSharedSave] = useState<{ from: string; to: string }>();
  const [generation, setGeneration] = useState(0);
  const [restoreStatus, setRestoreStatus] = useState<{ revision: string; error?: string }>();
  const [presetError, setPresetError] = useState(false);
  const [templates, setTemplates] = useState<Record<string, Profile>>({});
  const [preset, setPreset] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest>();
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

  const dirty = formDirty || generalDirty || routeDirty || jsonDirty;
  useEffect(() => {
    if (!dirty && !connectionDirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, connectionDirty]);
  function resetEditors() {
    setGeneration((key) => key + 1);
    setFormDirty(false);
    setGeneralDirty(false);
    setRouteDirty(false);
    setJsonDirty(false);
    setSharedSave(undefined);
    setRestoreStatus(undefined);
  }
  async function restoreBackup(input: RestoreInput) {
    setSaving(true);
    setRestoreStatus(undefined);
    try {
      const next = await restore(input);
      resetEditors();
      setRestoreStatus({ revision: next.revision });
    } catch (e) {
      setRestoreStatus({ revision: data.revision, error: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }
  const saveShared: Save = async (config, revision, options) => {
    const result = await save(config, revision, options);
    setSharedSave({ from: revision, to: result.revision });
    return result;
  };
  const sections = [
    ['general', tr('通用设置'), SlidersHorizontal, generalDirty],
    ['routing', tr('默认路由'), Route, routeDirty],
    ['webdav', tr('WebDAV 同步'), Cloud, connectionDirty],
    ['backup', tr('备份与恢复'), ArchiveRestore, false],
    ['json', tr('高级 JSON'), CodeXml, jsonDirty],
  ] as const;
  return (
    <>
      {system ? (
        <>
          <Heading overline="WORKSPACE / SETTINGS" title={tr('系统设置')}>
            {tr('管理共享设置、默认路由和配置备份。各服务商的地址、模型与凭据请在接口配置中编辑。')}
          </Heading>
          <fieldset className="settings-tabs" aria-label={tr('系统设置')}>
            {sections.map(([key, label, Icon, modified]) => (
              <button
                key={key}
                type="button"
                aria-pressed={section === key}
                onClick={() => setSection(key)}
              >
                <Icon size={16} />
                {label}
                {modified && <i aria-hidden="true" title={tr('有未保存的更改')} />}
              </button>
            ))}
          </fieldset>
        </>
      ) : (
        <Heading
          overline="WORKSPACE / CONFIGURATION"
          title={tr('接口配置')}
          action={
            <fieldset className="mode-switch" aria-label={tr('配置方式')}>
              <button type="button" disabled={saving} aria-pressed={!testing} onClick={() => onTest(false)}>
                <Settings2 size={15} />
                {tr('表单配置')}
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
            : tr('选择服务商预设，或填写第三方 API 的地址、模型和凭据。')}
        </Heading>
      )}
      <ConfirmDialog request={confirm} onClose={() => setConfirm(undefined)} />
      {presetError && ((!system && !testing) || (system && section === 'json')) && (
        <p className="notice error" role="alert">
          {tr('无法读取预设，仍可配置自定义接口。')}
        </p>
      )}
      <Fragment key={generation}>
        <div hidden={system || testing}>
          <VisualProfiles
            data={data}
            presets={templates}
            save={save}
            onTest={(name) => onTest(true, name)}
            sharedSave={sharedSave}
            dirty={formDirty}
            onDirty={setFormDirty}
            saving={saving}
            setSaving={setSaving}
          />
        </div>
        {(['general', 'routing'] as const).map((key) => (
          <div key={key} hidden={!system || section !== key}>
            <SettingsForm
              data={data}
              routing={key === 'routing'}
              save={saveShared}
              saving={saving}
              setSaving={setSaving}
              ask={setConfirm}
              onDirty={key === 'routing' ? setRouteDirty : setGeneralDirty}
              onConfig={() => onTest(false)}
            />
          </div>
        ))}
        <div hidden={!system || section !== 'json'}>
          <ConfigEditor
            data={data}
            save={save}
            saving={saving}
            setSaving={setSaving}
            initialPreset={preset}
            templates={templates}
            setConfirm={setConfirm}
            onDirty={setJsonDirty}
          />
        </div>
      </Fragment>
      <div hidden={!system || section !== 'webdav'}>
        <WebDavPanel
          active={system && section === 'webdav'}
          data={data}
          dirty={dirty}
          webdav={webdav}
          unlock={unlock}
          autoChanged={autoChanged}
          saving={saving}
          setSaving={setSaving}
          syncing={syncing}
          setSyncing={setSyncing}
          onDirty={setConnectionDirty}
          onPull={resetEditors}
        />
      </div>
      {system && section === 'backup' && (
        <section className="panel backup-panel">
          <h2>{tr('备份与恢复')}</h2>
          <p className="field-help">
            {tr('保存配置时会保留上一份备份。恢复只影响媒体配置，不会修改本机 WebDAV 连接。')}
          </p>
          <h3>{tr('配置文件')}</h3>
          <p className="config-path">
            <code>{data.config_path}</code>
          </p>
          <h3>{tr('上一份备份')}</h3>
          {data.backup ? (
            <>
              <p className="config-path">
                <code>{data.backup.path}</code>
              </p>
              <p className="field-help">
                {tr(
                  '备份保存于 {}，大小 {}。',
                  time.format(data.backup.modified),
                  `${(data.backup.bytes / 1024).toFixed(1)} KB`,
                )}
              </p>
              <RestoreButton
                data={data}
                dirty={dirty}
                disabled={saving || syncing}
                ask={setConfirm}
                onConfirm={restoreBackup}
              />
            </>
          ) : (
            <p className="field-help">{tr('暂无可恢复的备份。')}</p>
          )}
          {restoreStatus?.revision === data.revision &&
            (restoreStatus.error ? (
              <p role="alert" className="notice error">
                {restoreStatus.error}
              </p>
            ) : (
              <p role="status" className="notice">
                {tr('已从备份恢复配置。')}
              </p>
            ))}
        </section>
      )}
    </>
  );
}
