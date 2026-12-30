import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  FlaskConical,
  ImagePlus,
  LoaderCircle,
  Plus,
  Settings2,
  X,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  type Action,
  acceptsImages,
  actions,
  imageField,
  medium,
  validSize,
} from '../src/core/capabilities.js';
import { IMAGE_LIMIT } from '../src/core/errors.js';
import { request } from './api.js';
import type { Model, State } from './main.js';
import { getOperation, labels, type Op, routePreview } from './profile.js';
import type { useSubmission } from './submission.js';

export type Reference = { name: string; bytes: number; id: string } & (
  | { file: File }
  | { output: string; revision: string }
);

import { Estimate, type Quote } from './pricing.js';

interface Result {
  error_code?: string;
  status: string;
  task_id?: string;
  submitted: boolean;
  media: { path: string; bytes: number; width: number; height: number }[];
  errors: string[];
  warnings: string[];
  receipts: string[];
}
function ResultMapping({ op, count }: { op: Op; count: number }) {
  const url = op.result?.url ?? 'data.*.url';
  const base64 = op.result?.base64 ?? 'data.*.b64_json';
  const field =
    count && (op.transport === 'multipart' || op.image_encoding)
      ? imageField(op.image_field, op.image_encoding, count)
      : undefined;
  return (
    <section className="result-mapping" aria-label="请求与结果映射">
      <strong>
        {op.transport === 'multipart' ? 'multipart' : 'JSON'} · {op.poll ? '异步轮询' : '同步返回'}
      </strong>
      {count > 0 && <span>参考图 · {field ?? '自定义模板'}</span>}
      {op.poll && <span>轮询 · GET {op.poll.path}</span>}
      {op.poll?.content_path && <span>结果 · GET {op.poll.content_path}</span>}
      {url && <span>URL · {url}</span>}
      {base64 && <span>Base64 · {base64}</span>}
      {!url && !base64 && <span>直接接收媒体文件</span>}
    </section>
  );
}
interface Props {
  data: State;
  action: string;
  setAction: (action: string) => void;
  references: Reference[];
  setReferences: (next: Reference[]) => void;
  onConfig: () => void;
  onLibrary: () => void;
  tracking: ReturnType<typeof useSubmission>;
  onFinish: () => void;
}
const modelKey = (m: Model) => JSON.stringify([m.profile, m.model]);
const filename = (path: string) => path.split(/[\\/]/).at(-1) ?? '';

interface PreviewProps {
  source: File | string;
  alt: string;
  reference?: Reference;
  onState?: (id: string, ready?: boolean) => void;
  onUse?: (revision: string) => void;
  index?: number;
}
function Preview({ source, alt, reference, onState, onUse, index }: PreviewProps) {
  const [preview, setPreview] = useState<{ url: string; revision: string }>();
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const revision = reference && 'revision' in reference ? reference.revision : undefined;
  const id = reference?.id;
  useEffect(() => {
    const stop = new AbortController();
    let local = '';
    setFailed(false);
    setReady(false);
    setPreview(undefined);
    const load = async () => {
      let blob: Blob;
      let digest = '';
      if (typeof source === 'string') {
        const response = await request(`/api/preview/image/${encodeURIComponent(source)}`, {
          signal: stop.signal,
        });
        digest = response.headers.get('X-Image-Revision') ?? '';
        if (revision && revision !== digest) throw Error('Image changed');
        blob = await response.blob();
      } else blob = source;
      if (stop.signal.aborted) return;
      local = URL.createObjectURL(blob);
      setPreview({ url: local, revision: digest });
    };
    void load().catch(() => {
      if (!stop.signal.aborted) {
        setFailed(true);
        if (id) onState?.(id, false);
      }
    });
    return () => {
      stop.abort();
      if (local) URL.revokeObjectURL(local);
      if (id) onState?.(id);
    };
  }, [source, id, onState, revision]);
  if (failed) return <span className="preview-failed">无法预览</span>;
  return preview ? (
    <>
      <img
        src={preview.url}
        alt={alt}
        onLoad={() => {
          setReady(true);
          if (id) onState?.(id, true);
        }}
        onError={() => {
          setFailed(true);
          if (id) onState?.(id, false);
        }}
      />
      {ready && onUse && preview.revision && (
        <button
          type="button"
          className="studio-link reuse-result"
          aria-label={`用结果 ${index} 继续图生图`}
          onClick={() => onUse(preview.revision)}
        >
          <ImagePlus size={15} /> 用这张图替换参考图
        </button>
      )}
    </>
  ) : (
    <LoaderCircle className="spin" aria-label="加载预览" size={18} />
  );
}

function Controls({ model }: { model: Model }) {
  const parameters = Object.entries(model.params ?? {});
  const count = model.max_count ?? 1;
  if (!model.controls.length && count === 1 && !parameters.length) return null;
  return (
    <div className="form-grid studio-controls">
      {model.controls.includes('size') && (
        <label className="field" htmlFor="test-size">
          <span>输出尺寸</span>
          {model.sizes?.length ? (
            <select aria-label="输出尺寸" id="test-size" name="size" defaultValue={model.size}>
              {model.sizes.map((size) => (
                <option key={size}>{size}</option>
              ))}
            </select>
          ) : (
            <input
              aria-label="输出尺寸"
              id="test-size"
              name="size"
              defaultValue={model.size}
              required
              pattern="[1-9][0-9]{1,3}x[1-9][0-9]{1,3}"
              title="宽x高，例如 1024x1024"
              maxLength={20}
            />
          )}
        </label>
      )}
      {count > 1 && (
        <label className="field">
          <span>生成数量</span>
          <select name="n" aria-label="生成数量">
            {[1, 2, 3, 4].slice(0, count).map((value) => (
              <option key={value} value={value}>
                {value} 张
              </option>
            ))}
          </select>
        </label>
      )}
      {model.controls.includes('duration') && (
        <label className="field" htmlFor="test-duration">
          <span>时长（秒）</span>
          {model.durations?.length ? (
            <select id="test-duration" name="duration" defaultValue={model.duration}>
              {model.durations.map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          ) : (
            <input
              type="number"
              id="test-duration"
              name="duration"
              required
              defaultValue={model.duration}
              min={model.duration_range?.[0] ?? 0.001}
              max={model.duration_range?.[1] ?? 3600}
              step="any"
            />
          )}
        </label>
      )}
      {model.controls.includes('fps') && (
        <label className="field">
          <span>帧率</span>
          <input
            type="number"
            name="fps"
            min={1}
            max={120}
            defaultValue={model.fps}
            placeholder="接口默认值"
          />
        </label>
      )}
      {model.controls.includes('voice') && (
        <label className="field" htmlFor="test-voice">
          <span>音色</span>
          {model.voices?.length ? (
            <select aria-label="音色" id="test-voice" name="voice" defaultValue={model.voice}>
              {model.voices.map((voice) => (
                <option key={voice}>{voice}</option>
              ))}
            </select>
          ) : (
            <input
              aria-label="音色"
              id="test-voice"
              name="voice"
              required
              maxLength={512}
              defaultValue={model.voice}
            />
          )}
        </label>
      )}
      {model.controls.includes('speed') && (
        <label className="field">
          <span>语速</span>
          <input
            type="number"
            name="speed"
            min={0.25}
            max={4}
            step="any"
            required
            defaultValue={model.speed}
          />
        </label>
      )}
      {parameters.map(([key, spec]) => {
        const name = `param.${key}`;
        return (
          <label className="field" key={key} htmlFor={name}>
            <span>{key === 'strength' ? '重绘强度 · strength' : key}</span>
            {spec.type === 'number' ? (
              <input
                type="number"
                id={name}
                name={name}
                defaultValue={spec.default}
                required
                min={spec.min}
                max={spec.max}
                step="any"
              />
            ) : spec.type === 'boolean' || spec.choices ? (
              <select
                id={name}
                name={name}
                required
                defaultValue={spec.default === undefined ? '' : String(spec.default)}
              >
                {spec.default === undefined && <option value="">请选择</option>}
                {spec.type === 'boolean' ? (
                  <>
                    <option value="true">开启</option>
                    <option value="false">关闭</option>
                  </>
                ) : (
                  spec.choices?.map((value) => <option key={value}>{value}</option>)
                )}
              </select>
            ) : (
              <input id={name} name={name} required defaultValue={spec.default} maxLength={2048} />
            )}
          </label>
        );
      })}
    </div>
  );
}
function settings(form: HTMLFormElement, model: Model) {
  const data = new FormData(form);
  const params = Object.fromEntries(
    Object.entries(model.params ?? {}).map(([key, spec]) => {
      const v = data.get(`param.${key}`);
      return [key, spec.type === 'number' ? Number(v) : spec.type === 'boolean' ? v === 'true' : v];
    }),
  );
  return {
    profile: model.profile,
    model: model.model,
    prompt: String(data.get('prompt') ?? '').trim(),
    capability: model.capability,
    n: data.has('n') ? Number(data.get('n')) : undefined,
    voice: data.has('voice') ? String(data.get('voice')) : undefined,
    speed: data.has('speed') ? Number(data.get('speed')) : undefined,
    duration: data.has('duration') ? Number(data.get('duration')) : undefined,
    fps: data.get('fps') ? Number(data.get('fps')) : undefined,
    size: data.has('size') ? String(data.get('size')) : undefined,
    params,
  };
}

export function InterfaceTest({
  data,
  action,
  setAction,
  references: chosen,
  setReferences,
  onConfig,
  onLibrary,
  tracking,
  onFinish,
}: Props) {
  const [selection, setSelection] = useState('');
  const available = actions.filter((a) => data.models.some((m) => m.capability === a));
  const capability: Action = actions.find((a) => a === action) ?? available[0] ?? 'image';
  const kind = medium(capability);
  const needsImages = acceptsImages(capability);
  const references = needsImages ? chosen : [];
  const models = data.models.filter((m) => m.capability === capability);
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
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>();
  const [resultFolder, setResultFolder] = useState(output);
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
  const [draft, setDraft] = useState<{
    request_id: string;
    args: ReturnType<typeof settings>;
    revision: string;
    files: Reference[];
    endpoint: string;
    operation: Op;
  }>();
  const maxPrompt = model?.prompt_max ?? 12000;
  const tooMany = `此模型最多接收 ${limit} 张参考图，请移除多余图片或选择其他模型。`;
  const oversized = '参考图合计不能超过 24 MiB。';
  const issue =
    references.length > limit
      ? tooMany
      : total > IMAGE_LIMIT
        ? oversized
        : references.some((r) => 'output' in r && r.output !== imageFolder)
          ? '素材目录已更改，请重新选择项目图片。'
          : references.some((r) => previews[r.id] === false)
            ? '参考图无法预览，请移除后重新选择有效的图片。'
            : prompt.length > maxPrompt
              ? '提示词超出当前模型的长度限制。'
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
      setError('请选择非空的 PNG、JPEG 或 WebP 文件。');
      return;
    }
    if (list.length + references.length > limit)
      return setError(`还可添加 ${Math.max(0, limit - references.length)} 张参考图，请重新选择。`);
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
    if (!operation) return setError('接口配置已变化，请刷新后重新选择。');
    const args = settings(e.currentTarget, model);
    if (args.size && model.sizes && !model.sizes.includes(args.size)) {
      setError(`该模型支持的尺寸为 ${model.sizes.join('、')}`);
      return;
    }
    if (args.size !== undefined && !validSize(args.size)) {
      setError('输出尺寸的宽和高须在 64 至 4096 像素之间，例如 1024x1024。');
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
      setError('浏览器无法保存请求 ID，本次未提交。请启用会话存储后重试。');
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
          ? '连接中断，提交状态未知。请先查看任务与用量及服务商记录，避免重复提交。'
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
          <label className="field">
            <span>测试能力</span>
            <select
              aria-label="测试能力"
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
                  {available.length ? `${labels[capability]}（未配置）` : '暂无可测试的能力'}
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
              <span>接口与模型</span>
              <select
                aria-label="接口与模型"
                value={modelKey(model)}
                onChange={(e) => {
                  setSelection(e.target.value);
                  setResult(undefined);
                  setError('');
                }}
              >
                {models.map((m) => (
                  <option key={modelKey(m)} value={modelKey(m)}>
                    {m.profile} · {m.model || '接口默认模型'}
                    {m.enabled === false ? '（已停用）' : m.configured ? '' : '（待配置凭据）'}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {model?.enabled === false ? (
            <p className="notice" role="status">
              该模型已停用，请明确选择其他模型。
            </p>
          ) : (
            !model?.configured && (
              <div className="studio-setup">
                <p>
                  {model
                    ? '该接口尚未配置凭据。请补充密钥或选择其他接口。'
                    : available.length
                      ? '请选择已配置的能力，或在表单配置中启用该能力并保存。'
                      : '请先在表单配置中保存接口和模型。'}
                </p>
                <button type="button" className="secondary" onClick={onConfig}>
                  <Settings2 size={15} />
                  去配置接口
                </button>
              </div>
            )
          )}
          {needsImages && model && (
            <div className="studio-picker">
              <div className="reference-heading">
                <strong>
                  参考图{' '}
                  <small>
                    {references.length} / {limit}
                  </small>
                </strong>
                <button type="button" className="studio-link" onClick={onLibrary}>
                  从项目素材选择 <ArrowUpRight size={14} />
                </button>
              </div>
              <input
                type="file"
                aria-label="选择本机参考图"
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
                        alt={`参考图 ${index + 1} · ${f.name}`}
                        reference={f}
                        onState={updatePreview}
                      />
                      {references.length > 1 && (
                        <div className="reference-order">
                          {index > 0 && (
                            <button
                              type="button"
                              aria-label={`前移参考图 ${index + 1}`}
                              title="前移"
                              onClick={() => move(index, -1)}
                            >
                              <ArrowLeft size={15} />
                            </button>
                          )}
                          {index + 1 < references.length && (
                            <button
                              type="button"
                              aria-label={`后移参考图 ${index + 1}`}
                              title="后移"
                              onClick={() => move(index, 1)}
                            >
                              <ArrowRight size={15} />
                            </button>
                          )}
                        </div>
                      )}
                      <button
                        type="button"
                        aria-label={`移除参考图 ${index + 1}`}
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
                  {references.length ? '继续添加参考图' : '点击选择或拖入参考图'}
                </button>
              )}
              <p className="studio-hint">PNG、JPEG、WebP · 合计不超过 24 MiB · 确认前仅在本机预览</p>
            </div>
          )}
          <label className="field prompt-field">
            <span>
              {capability === 'speech' ? '朗读文本' : '提示词'}{' '}
              <small>
                {prompt.length} / {maxPrompt}
              </small>
            </span>
            <textarea
              aria-label={capability === 'speech' ? '朗读文本' : '提示词'}
              ref={promptInput}
              name="prompt"
              rows={4}
              required
              maxLength={maxPrompt}
              placeholder={
                capability === 'speech'
                  ? '输入一段用于测试语音合成的文字'
                  : `输入${labels[capability]}测试提示词`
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
              {busy ? '测试中…' : '检查并测试'}
            </button>
            <small>确认后将发送真实请求，可能产生费用</small>
          </div>
        </fieldset>
      </form>
      <section className="panel studio-output" aria-label="测试结果" aria-live="polite">
        <h2>测试结果</h2>
        {!result?.media.length && (
          <div className="result-canvas">
            {busy ? <LoaderCircle className="spin" size={30} /> : <FlaskConical size={30} />}
            <p>
              {busy
                ? '发送后可在任务与用量中查询，请勿重复提交。'
                : result
                  ? result.status === 'pending'
                    ? '任务待查询，请使用 media_get_task 查询进度。'
                    : result.status === 'cancelled'
                      ? '服务商已确认取消任务。'
                      : '没有收到可保存的文件'
                  : '提交后在这里查看测试结果'}
            </p>
          </div>
        )}
        {result?.task_id && (
          <p>
            任务 ID <code>{result.task_id}</code>
          </p>
        )}
        {result?.media.map((m, index) => (
          <div className="studio-result" key={m.path}>
            {kind === 'image' && (
              <Preview
                source={filename(m.path)}
                alt={`生成结果 ${index + 1}`}
                index={index + 1}
                onUse={
                  needsImages && output === resultFolder
                    ? (revision) => {
                        setReferences([
                          {
                            id: crypto.randomUUID(),
                            name: filename(m.path),
                            output,
                            revision,
                            bytes: m.bytes,
                          },
                        ]);
                        setError('');
                        promptInput.current?.focus();
                        promptInput.current?.select();
                      }
                    : undefined
                }
              />
            )}
            <p>
              已保存 · {m.width && m.height ? `${m.width} × ${m.height} · ` : ''}{' '}
              {(m.bytes / 1024).toFixed(1)} KB
            </p>
            <code>{m.path}</code>
          </div>
        ))}
        {result && (
          <>
            {result.errors.length > 0 && (
              <p className="notice error" role="alert">
                {result.submitted
                  ? '已尝试提交，请先核对服务商记录，避免重复扣费。'
                  : '未提交，请检查输入和接口配置。'}{' '}
                {result.errors.join(' ')}
              </p>
            )}
            {result.warnings.length > 0 && <p className="notice">{result.warnings.join(' ')}</p>}
            {result.receipts.length > 0 && (
              <p>
                可让 Agent 使用 media_recover 恢复任务。<code>{result.receipts.join(' ')}</code>
              </p>
            )}
            {result.media.length > 0 && (
              <button className="secondary" type="button" onClick={onLibrary}>
                查看项目素材 <ArrowUpRight size={15} />
              </button>
            )}
          </>
        )}
        <p className="studio-hint">
          保存目录 <code>{result ? resultFolder : output}</code>
        </p>
      </section>
      <dialog
        className="preview-dialog studio-confirm"
        aria-label="确认接口测试"
        ref={dialog}
        onClose={() => setDraft(undefined)}
      >
        {draft && (
          <>
            <h2>确认测试「{labels[capability]}」？</h2>
            <p>
              将向 <strong>{draft.args.profile}</strong> 发送
              {draft.files.length > 0 ? ` ${draft.files.length} 张原图（含元数据）和` : ''}
              {capability === 'speech' ? '朗读文本' : '提示词'}。
              {kind === 'image' ? `生成 ${draft.args.n ?? 1} 张图片。` : ''}服务商可能收费。
            </p>
            {tracking.warning && (
              <p className="notice error">
                上次测试尚未确认完成。请先核对任务和服务商记录，重新确认会发起新请求，可能重复收费。
              </p>
            )}
            <code>{draft.endpoint}</code>
            <ResultMapping op={draft.operation} count={draft.files.length} />
            <p>
              {[
                draft.args.model || '接口默认模型',
                draft.args.size,
                draft.args.duration && `${draft.args.duration} 秒`,
                draft.args.fps && `${draft.args.fps} fps`,
                draft.args.voice,
                draft.args.speed && `语速 ${draft.args.speed}`,
                ...Object.entries(draft.args.params).map(([key, value]) => `${key} = ${String(value)}`),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            <ol className="confirm-references">
              {draft.files.map((f) => (
                <li key={f.id}>{f.name}</li>
              ))}
            </ol>
            <p className="confirm-prompt">{draft.args.prompt}</p>
            {quoteError ? <p role="alert">{quoteError}</p> : <Estimate quote={quote} />}
            {draft.revision !== data.revision && <p role="alert">接口配置已变化，请取消并重新确认。</p>}
            <div className="button-row">
              <button type="button" className="secondary" onClick={() => dialog.current?.close()}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !quote || !!quote.error_code || draft.revision !== data.revision}
                onClick={() => void submit()}
              >
                <Check size={16} />
                确认发送测试
              </button>
            </div>
          </>
        )}
      </dialog>
    </div>
  );
}
