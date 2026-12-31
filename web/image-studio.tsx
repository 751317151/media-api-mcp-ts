import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  FlaskConical,
  ImagePlus,
  LoaderCircle,
  Plus,
  Settings2,
  X,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { type Action, acceptsImages, actions, medium, validSize } from '../src/core/capabilities.js';
import { IMAGE_LIMIT } from '../src/core/limits.js';
import { request } from './api.js';
import { TestConfirmDialog } from './confirm.js';
import { tr } from './i18n.js';
import type { Quote } from './pricing.js';
import { getOperation, labels, routePreview } from './profile.js';
import { Controls, Preview } from './studio-controls.js';
import { ResultPanel } from './studio-result.js';
import {
  type Draft,
  modelKey,
  type Reference,
  type Result,
  settings,
  useTestState,
} from './studio-shared.js';
import type { useSubmission } from './submission.js';
import type { State } from './ui.js';

export type { Reference } from './studio-shared.js';

interface Props {
  data: State;
  onlyProfile?: string;
  action: string;
  setAction: (action: string) => void;
  references: Reference[];
  setReferences: (next: Reference[]) => void;
  onConfig: () => void;
  onLibrary: () => void;
  tracking: ReturnType<typeof useSubmission>;
  onFinish: () => void;
}

export function InterfaceTest({
  data,
  onlyProfile,
  action,
  setAction,
  references: chosen,
  setReferences,
  onConfig,
  onLibrary,
  tracking,
  onFinish,
}: Props) {
  const [selection, setSelection] = useTestState(onlyProfile, '');
  const pool = onlyProfile ? data.models.filter((m) => m.profile === onlyProfile) : data.models;
  const available = actions.filter((a) => pool.some((m) => m.capability === a));
  const capability: Action =
    (onlyProfile ? available : actions).find((a) => a === action) ?? available[0] ?? 'image';
  const kind = medium(capability);
  const needsImages = acceptsImages(capability);
  const references = needsImages ? chosen : [];
  const models = pool.filter((m) => m.capability === capability);
  const preferred = data.config?.defaults?.[capability] ?? data.config?.default;
  const model =
    models.find((m) => modelKey(m) === selection) ??
    models.find((m) => m.profile === preferred) ??
    models[0];
  const profile = model && data.config?.profiles[model.profile];
  const limit = model?.max_input_images ?? (capability === 'image_video' ? 1 : 4);
  const imageFolder = data.config?.output ?? 'art_source/images';
  const output =
    kind === 'image'
      ? imageFolder
      : (data.config?.outputs?.[kind] ?? (kind === 'video' ? 'art_source/videos' : 'art_source/audio'));
  const total = references.reduce((acc, f) => acc + f.bytes, 0);
  const [prompt, setPrompt] = useTestState(onlyProfile, '');
  const [error, setError] = useTestState(onlyProfile, '');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useTestState<Result | undefined>(onlyProfile, undefined);
  const [resultFolder, setResultFolder] = useTestState(onlyProfile, output);
  const [dragging, setDragging] = useState(false);
  const [previews, setPreviews] = useState<Record<string, boolean>>({});
  const updatePreview = useCallback((id: string, ready?: boolean) => {
    setPreviews((previous) => {
      const next = { ...previous };
      if (ready === undefined) delete next[id];
      else next[id] = ready;
      return next;
    });
  }, []);
  const imagesReady = !needsImages || (references.length > 0 && references.every((r) => previews[r.id]));
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);
  const [draft, setDraft] = useState<Draft>();
  const maxPrompt = model?.prompt_max ?? 12000;
  const tooMany = tr('此模型最多接收 {} 张参考图，请移除多余图片或选择其他模型。', limit);
  const oversized = tr('参考图合计不能超过 24 MiB。');
  const issue =
    references.length > limit
      ? tooMany
      : total > IMAGE_LIMIT
        ? oversized
        : references.some((r) => 'output' in r && r.output !== imageFolder)
          ? tr('素材目录已更改，请重新选择项目图片。')
          : references.some((r) => previews[r.id] === false)
            ? tr('参考图无法预览，请移除后重新选择有效的图片。')
            : prompt.length > maxPrompt
              ? tr('提示词超出当前模型的长度限制。')
              : '';

  function add(files: FileList | null) {
    if (!files?.length || busy) return;
    const list = Array.from(files);
    if (
      list.some(
        (f) =>
          !f.size ||
          !/\.(?:jpe?g|png|webp)$/i.test(f.name) ||
          (f.type && !['image/png', 'image/webp', 'image/jpeg'].includes(f.type)),
      )
    ) {
      setError(tr('请选择非空的 PNG、JPEG 或 WebP 文件。'));
      return;
    }
    if (list.length + references.length > limit)
      return setError(tr('还可添加 {} 张参考图，请重新选择。', Math.max(0, limit - references.length)));
    if (list.reduce((sum, f) => sum + f.size, total) > IMAGE_LIMIT) return setError(oversized);
    setError('');
    setReferences([
      ...references,
      ...list.map((file) => ({ file, name: file.name, bytes: file.size, id: crypto.randomUUID() })),
    ]);
  }
  function review(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (
      !model?.configured ||
      model.enabled === false ||
      !profile ||
      !imagesReady ||
      !prompt.trim() ||
      busy ||
      issue
    )
      return;
    const operation = getOperation(profile, capability);
    if (!operation) return setError(tr('接口配置已变化，请刷新后重新选择。'));
    const args = settings(e.currentTarget, model);
    if (args.size && model.sizes && !model.sizes.includes(args.size)) {
      setError(tr('该模型支持的尺寸为 {}', model.sizes.join('、')));
      return;
    }
    if (args.size !== undefined && !validSize(args.size)) {
      setError(tr('输出尺寸的宽和高须在 64 至 4096 像素之间，例如 1024x1024。'));
      e.currentTarget.querySelector<HTMLInputElement>('input[name="size"]')?.focus();
      return;
    }
    setError('');
    setDraft({
      request_id: crypto.randomUUID(),
      args,
      revision: data.revision,
      files: references,
      operation,
      endpoint: routePreview(
        args.voice ? { ...profile, audio: { ...profile.audio, voice: args.voice } } : profile,
        capability,
        profile.base_url,
        model.model,
      ),
    });
  }
  function move(index: number, step: -1 | 1) {
    const item = references[index];
    if (!item || !references[index + step]) return;
    const next = references.toSpliced(index, 1);
    next.splice(index + step, 0, item);
    setReferences(next);
  }
  const [quote, setQuote] = useState<Quote>();
  const [quoteError, setQuoteError] = useState('');
  useEffect(() => {
    setQuote(undefined);
    setQuoteError('');
    if (!draft) return;
    const ctrl = new AbortController();
    const { profile, model, capability, n, duration } = draft.args;
    void request('/api/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': draft.revision },
      body: JSON.stringify({ profile, model, capability, n, duration }),
      signal: ctrl.signal,
    })
      .then((r) => r.json())
      .then((q) => {
        if (!ctrl.signal.aborted) setQuote(q);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setQuoteError(e.message);
      });
    return () => ctrl.abort();
  }, [draft]);
  useEffect(() => {
    if (draft && !dialog.current?.open) dialog.current?.showModal();
  }, [draft]);
  async function submit() {
    if (!draft || !quote || quote.error_code || inFlight.current || draft.revision !== data.revision)
      return;
    if (!tracking.start(draft.request_id)) {
      dialog.current?.close();
      setError(tr('浏览器无法保存请求 ID，本次未提交。请启用会话存储后重试。'));
      return;
    }
    inFlight.current = true;
    const form = new FormData();
    form.append(
      'options',
      JSON.stringify({ ...draft.args, request_id: draft.request_id, confirm_upload: true }),
    );
    for (const [i, f] of draft.files.entries()) {
      if ('file' in f) form.append('image', f.file, `input-${i + 1}`);
      else form.append('image', `${f.revision}/${f.name}`);
    }
    dialog.current?.close();
    setError('');
    setBusy(true);
    setResult(undefined);
    let rejected = false;
    try {
      const response = await request('/api/test', {
        method: 'POST',
        headers: { 'If-Match': draft.revision },
        body: form,
        // 生成请求可能等待数分钟，由服务端总超时控制，不在浏览器侧中断。
        timeoutMs: 0,
      });
      const result: Result = await response.json();
      if (
        !result.submitted &&
        !['duplicate_request', 'request_id_conflict'].includes(result.error_code ?? '')
      )
        rejected = true;
      setResult(result);
      setResultFolder(output);
    } catch (e) {
      setError(
        e instanceof TypeError || e instanceof SyntaxError
          ? tr('连接中断，提交状态未知。请先查看任务与用量及服务商记录，避免重复提交。')
          : (e as Error).message,
      );
    } finally {
      tracking.finish(draft.request_id, rejected);
      inFlight.current = false;
      setBusy(false);
      onFinish();
    }
  }
  return (
    <div className="studio-layout">
      <form className="panel studio-form" onSubmit={review} onChangeCapture={() => setError('')}>
        <fieldset disabled={busy} className="studio-inputs">
          {onlyProfile && (
            <p className="field-help wide">
              {tr('仅测试已保存的接口 {}。点击上方“测试接口”可查看全部接口。', onlyProfile)}
            </p>
          )}
          <label className="field">
            <span>{tr('测试能力')}</span>
            <select
              aria-label={tr('测试能力')}
              disabled={!available.length}
              value={capability}
              onChange={(e) => {
                setAction(e.target.value);
                setSelection('');
                setError('');
                setResult(undefined);
                setPrompt('');
                setReferences([]);
                setPreviews({});
              }}
            >
              {!available.includes(capability) && (
                <option disabled value={capability}>
                  {available.length ? tr('{}（未配置）', labels[capability]) : tr('暂无可测试的能力')}
                </option>
              )}
              {available.map((a) => (
                <option key={a} value={a}>
                  {labels[a]}
                </option>
              ))}
            </select>
          </label>
          {model && profile ? (
            <label className="field">
              <span>{tr('接口与模型')}</span>
              <select
                aria-label={tr('接口与模型')}
                value={modelKey(model)}
                onChange={(e) => {
                  setSelection(e.target.value);
                  setResult(undefined);
                  setError('');
                }}
              >
                {models.map((m) => (
                  <option key={modelKey(m)} value={modelKey(m)}>
                    {m.profile} · {m.model || tr('接口默认模型')}
                    {m.enabled === false ? tr('（已停用）') : m.configured ? '' : tr('（待配置凭据）')}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {model?.enabled === false ? (
            <p className="notice" role="status">
              {tr('该模型已停用，请明确选择其他模型。')}
            </p>
          ) : (
            !model?.configured && (
              <div className="studio-setup">
                <p>
                  {model
                    ? tr('该接口尚未配置凭据。请补充密钥或选择其他接口。')
                    : available.length
                      ? tr('请选择已配置的能力，或在表单配置中启用该能力并保存。')
                      : tr('请先在表单配置中保存接口和模型。')}
                </p>
                <button type="button" className="secondary" onClick={onConfig}>
                  <Settings2 size={15} />
                  {tr('去配置接口')}
                </button>
              </div>
            )
          )}
          {needsImages && model && (
            <div className="studio-picker">
              <div className="reference-heading">
                <strong>
                  {tr('参考图')}{' '}
                  <small>
                    {references.length} / {limit}
                  </small>
                </strong>
                <button type="button" className="studio-link" onClick={onLibrary}>
                  {tr('从项目素材选择')} <ArrowUpRight size={14} />
                </button>
              </div>
              <input
                type="file"
                aria-label={tr('选择本机参考图')}
                hidden
                multiple={limit > 1}
                ref={filePicker}
                accept="image/png,image/jpeg,image/webp"
                onChange={(e) => {
                  add(e.target.files);
                  e.target.value = '';
                }}
              />
              {references.length > 0 && (
                <div className="reference-strip">
                  {references.map((f, index) => (
                    <div className="reference-tile" key={f.id}>
                      <Preview
                        source={'file' in f ? f.file : f.name}
                        alt={tr('参考图 {} · {}', index + 1, f.name)}
                        reference={f}
                        onState={updatePreview}
                      />
                      {references.length > 1 && (
                        <div className="reference-order">
                          {index > 0 && (
                            <button
                              type="button"
                              aria-label={tr('前移参考图 {}', index + 1)}
                              title={tr('前移')}
                              onClick={() => move(index, -1)}
                            >
                              <ArrowLeft size={15} />
                            </button>
                          )}
                          {index + 1 < references.length && (
                            <button
                              type="button"
                              aria-label={tr('后移参考图 {}', index + 1)}
                              title={tr('后移')}
                              onClick={() => move(index, 1)}
                            >
                              <ArrowRight size={15} />
                            </button>
                          )}
                        </div>
                      )}
                      <button
                        type="button"
                        aria-label={tr('移除参考图 {}', index + 1)}
                        onClick={() => {
                          setReferences(references.filter((_, i) => i !== index));
                          setError('');
                        }}
                      >
                        <X size={15} />
                      </button>
                      <span title={f.name}>
                        {index + 1} · {f.name}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {references.length < limit && (
                <button
                  type="button"
                  className={`studio-drop${dragging ? ' dragging' : ''}${references.length ? ' compact' : ''}`}
                  onClick={() => filePicker.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragging(false);
                    add(e.dataTransfer.files);
                  }}
                >
                  {references.length ? <Plus size={16} /> : <ImagePlus size={25} />}
                  {references.length ? tr('继续添加参考图') : tr('点击选择或拖入参考图')}
                </button>
              )}
              <p className="studio-hint">
                {tr('PNG、JPEG、WebP · 合计不超过 24 MiB · 确认前仅在本机预览')}
              </p>
            </div>
          )}
          <label className="field prompt-field">
            <span>
              {capability === 'speech' ? tr('朗读文本') : tr('提示词')}{' '}
              <small>
                {prompt.length} / {maxPrompt}
              </small>
            </span>
            <textarea
              aria-label={capability === 'speech' ? tr('朗读文本') : tr('提示词')}
              ref={promptInput}
              name="prompt"
              rows={4}
              required
              maxLength={maxPrompt}
              placeholder={
                capability === 'speech'
                  ? tr('输入一段用于测试语音合成的文字')
                  : tr('输入{}测试提示词', labels[capability])
              }
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </label>
          {model && <Controls model={model} key={capability + modelKey(model) + data.revision} />}
          {issue || error ? (
            <p role="alert" className="notice error">
              {issue || error}
            </p>
          ) : null}
          <div className="studio-submit">
            <button
              type="submit"
              className="primary"
              disabled={
                busy ||
                !model?.configured ||
                model.enabled === false ||
                !imagesReady ||
                !prompt.trim() ||
                !!issue
              }
            >
              {busy ? <LoaderCircle className="spin" size={16} /> : <FlaskConical size={16} />}
              {busy ? tr('测试中…') : tr('检查并测试')}
            </button>
            <small>{tr('确认后将发送真实请求，可能产生费用')}</small>
          </div>
        </fieldset>
      </form>
      <ResultPanel
        result={result}
        busy={busy}
        kind={kind}
        output={output}
        resultFolder={resultFolder}
        onLibrary={onLibrary}
        onReuse={
          needsImages && output === resultFolder
            ? (name, bytes, revision) => {
                setReferences([{ id: crypto.randomUUID(), name, output, revision, bytes }]);
                setError('');
                promptInput.current?.focus();
                promptInput.current?.select();
              }
            : undefined
        }
      />
      <TestConfirmDialog
        draft={draft}
        capability={capability}
        kind={kind}
        revision={data.revision}
        tracking={tracking}
        quote={quote}
        quoteError={quoteError}
        busy={busy}
        dialog={dialog}
        onClose={() => setDraft(undefined)}
        onSubmit={() => void submit()}
      />
    </div>
  );
}
