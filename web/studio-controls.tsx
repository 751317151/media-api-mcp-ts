import { ImagePlus, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { imageField } from '../src/core/capabilities.js';
import { request } from './api.js';
import { tr } from './i18n.js';
import type { Op } from './profile.js';
import type { Reference } from './studio-shared.js';
import type { Model } from './ui.js';

export function ResultMapping({ op, count }: { op: Op; count: number }) {
  const url = op.result?.url ?? 'data.*.url';
  const base64 = op.result?.base64 ?? 'data.*.b64_json';
  const field =
    count && (op.transport === 'multipart' || op.image_encoding)
      ? imageField(op.image_field, op.image_encoding, count)
      : undefined;
  return (
    <section className="result-mapping" aria-label={tr('请求与结果映射')}>
      <strong>
        {op.transport === 'multipart' ? 'multipart' : 'JSON'} · {op.poll ? tr('异步轮询') : tr('同步返回')}
      </strong>
      {count > 0 && <span>{tr('参考图 · {}', field ?? tr('自定义模板'))}</span>}
      {op.poll && (
        <span>
          {tr('轮询 · GET')} {op.poll.path}
        </span>
      )}
      {op.poll?.content_path && (
        <span>
          {tr('结果 · GET')} {op.poll.content_path}
        </span>
      )}
      {url && <span>URL · {url}</span>}
      {base64 && <span>Base64 · {base64}</span>}
      {!url && !base64 && <span>{tr('直接接收媒体文件')}</span>}
    </section>
  );
}

interface PreviewProps {
  source: File | string;
  alt: string;
  reference?: Reference;
  onState?: (id: string, ready?: boolean) => void;
  onUse?: (revision: string) => void;
  index?: number;
}
export function Preview({ source, alt, reference, onState, onUse, index }: PreviewProps) {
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
          // 大图预览可能接近 24 MiB，放宽读取超时。
          timeoutMs: 60_000,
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
  if (failed) return <span className="preview-failed">{tr('无法预览')}</span>;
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
          aria-label={tr('用结果 {} 继续图生图', index)}
          onClick={() => onUse(preview.revision)}
        >
          <ImagePlus size={15} /> {tr('用这张图替换参考图')}
        </button>
      )}
    </>
  ) : (
    <LoaderCircle className="spin" aria-label={tr('加载预览')} size={18} />
  );
}

export function Controls({ model }: { model: Model }) {
  const parameters = Object.entries(model.params ?? {});
  const count = model.max_count ?? 1;
  if (!model.controls.length && count === 1 && !parameters.length) return null;
  return (
    <div className="form-grid studio-controls">
      {model.controls.includes('size') && (
        <label className="field" htmlFor="test-size">
          <span>{tr('输出尺寸')}</span>
          {model.sizes?.length ? (
            <select aria-label={tr('输出尺寸')} id="test-size" name="size" defaultValue={model.size}>
              {model.sizes.map((size) => (
                <option key={size}>{size}</option>
              ))}
            </select>
          ) : (
            <input
              aria-label={tr('输出尺寸')}
              id="test-size"
              name="size"
              defaultValue={model.size}
              required
              pattern="[1-9][0-9]{1,3}x[1-9][0-9]{1,3}"
              title={tr('宽x高，例如 1024x1024')}
              maxLength={20}
            />
          )}
        </label>
      )}
      {count > 1 && (
        <label className="field">
          <span>{tr('生成数量')}</span>
          <select name="n" aria-label={tr('生成数量')}>
            {[1, 2, 3, 4].slice(0, count).map((value) => (
              <option key={value} value={value}>
                {tr('{} 张', value)}
              </option>
            ))}
          </select>
        </label>
      )}
      {model.controls.includes('duration') && (
        <label className="field" htmlFor="test-duration">
          <span>{tr('时长（秒）')}</span>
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
          <span>{tr('帧率')}</span>
          <input
            type="number"
            name="fps"
            min={1}
            max={120}
            defaultValue={model.fps}
            placeholder={tr('接口默认值')}
          />
        </label>
      )}
      {model.controls.includes('voice') && (
        <label className="field" htmlFor="test-voice">
          <span>{tr('音色')}</span>
          {model.voices?.length ? (
            <select aria-label={tr('音色')} id="test-voice" name="voice" defaultValue={model.voice}>
              {model.voices.map((voice) => (
                <option key={voice}>{voice}</option>
              ))}
            </select>
          ) : (
            <input
              aria-label={tr('音色')}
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
          <span>{tr('语速')}</span>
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
            <span>{key === 'strength' ? tr('重绘强度 · strength') : key}</span>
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
                {spec.default === undefined && <option value="">{tr('请选择')}</option>}
                {spec.type === 'boolean' ? (
                  <>
                    <option value="true">{tr('开启')}</option>
                    <option value="false">{tr('关闭')}</option>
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
