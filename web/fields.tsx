import { ChevronDown, Clock3, Image, Images, KeyRound, LockKeyhole, Video, Volume2 } from 'lucide-react';
import { type InputHTMLAttributes, type RefObject, useRef } from 'react';
import {
  type Action,
  acceptsImages,
  type ImageEncoding,
  imageField,
  inputCapacity,
  isImageArray,
  maxInputImages,
} from '../src/core/capabilities.js';
import type { ConfirmRequest } from './confirm.js';
import { tr } from './i18n.js';
import { ModelField } from './models.js';
import {
  type Auth,
  actions,
  type Draft,
  differentReferences,
  envName,
  formActions,
  formLabel,
  getOperation,
  labels,
  type Op,
  type Poll,
  type Profile,
  type ReferenceMode,
  referenceMode,
  routes,
  setImageFormat,
  setReferenceMode,
  toggleAction,
  toggleReferences,
  updateDraftOperation,
} from './profile.js';

export const icons = { images: Image, videos: Video, audio: Volume2 };
export const operationIcon = (a: Action) => (a === 'image_to_image' ? Images : icons[routes[a][0]]);
type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & {
  label: string;
  value?: string | number;
  set: (value: string) => void;
  wide?: boolean;
};
export function Field({ label, value, set, wide, ...props }: InputProps) {
  return (
    <label className={wide ? 'field wide' : 'field'}>
      <span>{label}</span>
      <input
        aria-label={label}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        value={value ?? ''}
        onChange={(e) => set(e.target.value)}
        {...props}
      />
    </label>
  );
}
function NumberField({
  label,
  value,
  set,
  min,
  max,
  step = 1,
}: {
  label: string;
  value: number;
  set: (v: number) => void;
  min: number;
  max: number;
  step?: number | 'any';
}) {
  return (
    <Field
      label={label}
      type="number"
      min={min}
      max={max}
      step={step}
      required
      value={Number.isFinite(value) ? value : ''}
      set={(v) => set(v === '' ? Number.NaN : Number(v))}
    />
  );
}
function Choice<T extends string>({
  label,
  value,
  options,
  set,
}: {
  label: string;
  value: T;
  options: Partial<Record<T, string>>;
  set: (v: T) => void;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <select aria-label={label} value={value} onChange={(e) => set(e.target.value as T)}>
        {Object.entries<string | undefined>(options).map(([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ))}
      </select>
    </label>
  );
}
export function Credentials({
  draft,
  secret,
  stored,
  moved,
  env,
  change,
}: {
  draft: Draft;
  secret: RefObject<HTMLInputElement | null>;
  stored: boolean;
  moved: boolean;
  env?: string;
  change: (v: Auth) => void;
}) {
  const auth = draft.profile.auth ?? {};
  const type = auth.type ?? 'bearer';
  const useEnv = auth.key_env != null;
  return (
    <div className="form-grid credentials">
      <Choice
        label={tr('认证方式')}
        value={type}
        options={{
          bearer: 'Bearer Token',
          header: tr('自定义请求头'),
          none: tr('无需认证'),
        }}
        set={(v) => {
          if (v === 'none') change({ type: 'none' });
          else
            change({
              type: v,
              ...(v === 'header' ? { header: auth.header ?? 'X-API-Key' } : {}),
              ...(useEnv ? { key_env: auth.key_env } : {}),
            });
        }}
      />
      {type !== 'none' && (
        <Choice
          label={tr('凭据来源')}
          value={useEnv ? 'env' : 'store'}
          options={{
            store: tr('系统凭据库'),
            env: tr('环境变量'),
          }}
          set={(v) => change({ ...auth, key_env: v === 'env' ? env || envName(draft.name) : undefined })}
        />
      )}
      {type === 'header' && (
        <Field
          label={tr('请求头名称')}
          value={auth.header ?? 'X-API-Key'}
          placeholder="X-API-Key"
          maxLength={80}
          set={(header) => change({ ...auth, header })}
        />
      )}
      {type === 'none' ? (
        <p className="field-help no-auth">{tr('适用于无需 API Key 的接口。')}</p>
      ) : useEnv ? (
        <>
          <Field
            label={tr('环境变量名')}
            value={auth.key_env ?? ''}
            placeholder="MEDIA_API_KEY"
            wide={type !== 'header'}
            maxLength={96}
            set={(key_env) => change({ ...auth, key_env })}
          />
          <p className="field-help wide">{tr('只填写变量名称。设置变量后，请重启读取它的服务进程。')}</p>
        </>
      ) : (
        <>
          <label className={type === 'header' ? 'field' : 'field wide'}>
            <span>API Key {stored && <small className="saved-key">{tr('已保存')}</small>}</span>
            <span className="masked-field">
              <KeyRound size={15} />
              <input
                ref={secret}
                aria-label="API Key"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                maxLength={4096}
                placeholder={stored ? tr('留空保留，输入新密钥可替换') : tr('粘贴密钥，也可稍后填写')}
              />
            </span>
          </label>
          <p className="field-help wide">
            <LockKeyhole size={13} />
            {moved
              ? tr('名称或地址已改变，原密钥不会迁移。请为新地址填写密钥。')
              : tr('密钥仅保存在本机系统凭据库，不写入配置文件。')}
          </p>
        </>
      )}
    </div>
  );
}

const csv = (value: string) =>
  value
    .split(/[,，]/)
    .map((v) => v.trim())
    .filter(Boolean);
function ListField({
  label,
  items,
  set,
  placeholder,
}: {
  label: string;
  items: string[];
  set: (v: string[]) => void;
  placeholder?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        aria-label={label}
        defaultValue={items.join(', ')}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => set(csv(e.target.value))}
      />
    </label>
  );
}
function PollFields({ poll, change }: { poll: Poll; change: (v: Partial<Poll>) => void }) {
  return (
    <div className="form-grid poll-fields wide">
      <Field
        label={tr('轮询路径')}
        value={poll.path}
        set={(path) => change({ path })}
        placeholder="jobs/{id}"
        disabled={poll.routing === 'bfl'}
      />
      <NumberField
        label={tr('轮询间隔（秒）')}
        min={1}
        max={120}
        step="any"
        value={poll.interval ?? 3}
        set={(interval) => change({ interval })}
      />
      <Field label={tr('任务 ID 字段')} value={poll.id ?? 'id'} set={(id) => change({ id })} />
      <Field label={tr('状态字段')} value={poll.state ?? 'status'} set={(state) => change({ state })} />
      <ListField
        label={tr('成功状态')}
        items={poll.ready ?? ['succeeded', 'completed']}
        set={(ready) => change({ ready })}
      />
      <ListField
        label={tr('失败状态')}
        items={poll.failed ?? ['failed', 'cancelled', 'canceled', 'error']}
        set={(failed) => change({ failed })}
      />
      <Field
        label={tr('文件下载路径（选填）')}
        wide
        value={poll.content_path}
        set={(v) => change({ content_path: v || undefined })}
        placeholder="jobs/{id}/content"
      />
      <p className="field-help wide">
        {tr('用 {} 标记任务号的位置。多个状态用逗号分隔，大小写与服务商返回值保持一致。', '{id}')}
      </p>
    </div>
  );
}
// 用 getter 让语言切换后立即生效，避免模块加载时就把文案固定为某一种语言。
const uploadFormats = {
  get multipart() {
    return tr('表单上传 · multipart');
  },
  get base64() {
    return tr('JSON · Base64 单图');
  },
  get data_uri() {
    return tr('JSON · Data URI 单图');
  },
  get base64_array() {
    return tr('JSON · Base64 数组');
  },
  get data_uri_array() {
    return tr('JSON · Data URI 数组');
  },
} satisfies Record<ImageEncoding | 'multipart', string>;

export function referenceSummary(op: Op) {
  const count = maxInputImages(op, 'image_to_image');
  const limit = tr('最多 {} 张参考图', count);
  if (op.transport !== 'multipart' && op.body) return tr('JSON · 自定义图片模板 · {}', limit);
  const field = imageField(op.image_field, op.image_encoding, 1);
  if (op.image_encoding) return `${uploadFormats[op.image_encoding]} · ${field} · ${limit}`;
  const many = imageField(op.image_field, undefined, 2);
  return `multipart · ${field}${count === 1 || many === field ? '' : ` / ${many}`} · ${limit}`;
}
function ReferenceFields({ op, change }: { op: Op; change: (patch: Partial<Op>) => void }) {
  const format = op.image_encoding ?? 'multipart';
  const auto = imageField(undefined, op.image_encoding, 1);
  const single = inputCapacity(op, 'image_to_image') === 1;
  const countField = !single && (
    <Choice
      label={tr('最多参考图数')}
      value={String(op.max_input_images ?? 4)}
      options={{
        '1': tr('1 张'),
        '2': tr('2 张'),
        '3': tr('3 张'),
        '4': tr('4 张'),
      }}
      set={(v) => change({ max_input_images: Number(v) })}
    />
  );
  const strength = op.params?.strength;
  const canSetStrength =
    !op.body &&
    (!strength ||
      (strength.type === 'number' &&
        strength.min === 0 &&
        strength.max === 1 &&
        strength.default !== undefined));
  const setStrength = (value?: number) => {
    const params = { ...op.params };
    if (value === undefined) delete params.strength;
    else params.strength = { type: 'number', min: 0, max: 1, default: value };
    change({ params: Object.keys(params).length ? params : undefined });
  };
  if (op.body && op.transport !== 'multipart')
    return (
      <div className="form-grid reference-fields">
        {countField}
        <p className="wide field-help">
          {single ? tr('限 1 张参考图。') : ''}
          {tr('参考图按自定义 JSON 模板发送。可在接口 JSON 中调整图片字段。')}
        </p>
      </div>
    );
  return (
    <div className="form-grid reference-fields">
      {!op.body && (
        <Choice
          label={tr('参考图格式')}
          value={format}
          options={uploadFormats}
          set={(v: keyof typeof uploadFormats) =>
            change(
              v === 'multipart'
                ? { transport: 'multipart', image_encoding: undefined }
                : {
                    transport: 'json',
                    image_encoding: v,
                    max_input_images: isImageArray(v) ? op.max_input_images : undefined,
                  },
            )
          }
        />
      )}
      <Field
        label={tr('参考图字段名')}
        wide={!!op.body}
        value={op.image_field === 'auto' ? '' : op.image_field}
        placeholder={op.image_encoding ? tr('自动 · {}', auto) : tr('自动 · image / image[]')}
        maxLength={66}
        set={(field) => change({ image_field: field || undefined })}
      />
      <p className="field-help wide">
        {single ? tr('限 1 张参考图。') : ''}
        {format === 'multipart'
          ? tr('留空时单图用 image，多图用 image[]。')
          : format.startsWith('data_uri')
            ? tr('图片数据含 data:image/...;base64, 前缀。')
            : tr('仅发送 Base64 数据，不含格式前缀。')}
      </p>
      {countField}
      {canSetStrength && (
        <label className="check-line strength-control">
          <input
            type="checkbox"
            checked={!!strength}
            onChange={(e) => setStrength(e.target.checked ? 0.65 : undefined)}
          />
          {tr('启用重绘强度（strength）')}
        </label>
      )}
      {canSetStrength && strength?.type === 'number' && (
        <>
          <NumberField
            label={tr('默认重绘强度')}
            min={0}
            max={1}
            step="any"
            value={strength.default ?? 0.65}
            set={setStrength}
          />
          <p className="field-help wide">
            {tr('仅在模型支持 0 至 1 的 strength 参数时启用。生成时可单独调整。')}
          </p>
        </>
      )}
    </div>
  );
}
function OperationFields({
  p,
  a,
  name,
  op,
  change,
}: {
  p: Profile;
  a: Action;
  name: string;
  op: Op;
  change: (v: Partial<Op>) => void;
}) {
  const Icon = operationIcon(a);
  const lastPoll = useRef<Poll | null>(null);
  const patchResult = (v: Op['result']) => change({ result: { ...op.result, ...v } });
  const reference = a === 'image_to_image' || a === 'edit';
  const imageInput = acceptsImages(a);
  return (
    <section className="operation" aria-label={tr('{}参数', name)}>
      <div className="operation-top">
        <strong>
          <Icon size={15} />
          {name}
        </strong>
        <Field
          label={tr('{}请求路径', name)}
          value={op.path}
          placeholder={routes[a][2]}
          maxLength={512}
          set={(path) => change({ path })}
        />
        <ModelField
          target={a}
          label={tr('{}模型', name)}
          value={op.model}
          placeholder={p.model || tr('沿用默认模型')}
          set={(model) => change({ model: model || undefined })}
        />
      </div>
      {reference && <ReferenceFields op={op} change={change} />}
      <details className="extra">
        <summary>
          <ChevronDown size={15} />
          {op.poll ? tr('异步轮询') : tr('同步返回')} {tr('· 请求与结果设置')}
        </summary>
        <div className="form-grid">
          {!reference && !op.image_encoding && (
            <Choice
              label={tr('请求格式')}
              value={op.transport ?? 'json'}
              options={
                imageInput && !op.body
                  ? {
                      multipart: tr('表单上传 · multipart'),
                    }
                  : {
                      json: 'JSON',
                      multipart: tr('表单上传 · multipart'),
                    }
              }
              set={(transport) => change({ transport })}
            />
          )}
          <ModelField
            target={`other-${a}`}
            label={tr('其他模型 ID')}
            placeholder={tr('多个模型用逗号分隔')}
            value={op.models?.join(', ') ?? ''}
            set={(text) => {
              const models = csv(text);
              change({ models: models.length ? models : undefined });
            }}
          />
          {imageInput && !reference && op.transport === 'multipart' && (
            <Field
              wide
              label={tr('图片字段名')}
              value={op.image_field ?? 'auto'}
              set={(image_field) => change({ image_field })}
            />
          )}
          <Field
            label={tr('{}单次估价（美元）', name)}
            type="number"
            min={0}
            max={100000}
            step="any"
            placeholder={tr('未知')}
            value={op.cost_usd}
            set={(v) => change({ cost_usd: v ? Number(v) : undefined })}
          />
          <Field
            label={tr('结果 URL 字段')}
            value={op.result?.url ?? 'data.*.url'}
            set={(url) => patchResult({ url })}
          />
          <Field
            label={tr('结果 Base64 字段')}
            value={op.result?.base64 ?? 'data.*.b64_json'}
            set={(base64) => patchResult({ base64 })}
          />
          <p className="field-help wide">
            {tr('嵌套字段用点号连接，数组用 * 匹配。返回媒体文件时可保留默认值。')}
          </p>
          <Choice
            label={tr('生成请求幂等头')}
            value={op.idempotency_header ?? ''}
            options={{
              '': tr('关闭'),
              'Idempotency-Key': 'Idempotency-Key',
              'X-Idempotency-Key': 'X-Idempotency-Key',
            }}
            set={(value) => change({ idempotency_header: value || undefined })}
          />
          <p className="field-help wide">
            {tr(
              '仅在服务商支持时启用。Agent 提供 request_id 后，首次生成会发送派生键，提交失败不会自动重发。',
            )}
          </p>
          {op.body && !reference && (
            <p className="field-help wide">
              {tr('此接口有自定义请求模板，表单会保留它。可在接口 JSON 中调整字段映射。')}
            </p>
          )}
          <label className="check-line wide">
            <input
              type="checkbox"
              checked={!!op.poll}
              onChange={(e) => {
                if (op.poll) lastPoll.current = op.poll;
                change({
                  poll: e.target.checked ? (lastPoll.current ?? { path: 'jobs/{id}' }) : undefined,
                });
              }}
            />
            <Clock3 size={15} />
            {tr('异步轮询')}
          </label>
          {op.poll && (
            <PollFields
              poll={op.poll}
              change={(v) => change({ poll: { path: 'jobs/{id}', ...op.poll, ...v } })}
            />
          )}
        </div>
      </details>
    </section>
  );
}

export function Capabilities({
  draft,
  change,
  confirm,
}: {
  draft: Draft;
  change: (d: Draft) => void;
  confirm: (request: ConfirmRequest) => void;
}) {
  const { active, profile: p } = draft;
  const update = (v: Partial<Profile>) => change({ ...draft, profile: { ...p, ...v } });
  const groups = active.map((a) => routes[a][0]);
  const mode = referenceMode(draft);
  function chooseMode(next: ReferenceMode) {
    const apply = () => change(setReferenceMode(draft, next));
    if (next !== 'shared' || !differentReferences(p)) return apply();
    confirm({
      title: tr('共用参考图接口'),
      message: tr(
        '两项配置不同。将用{}的路径、模型和请求设置替换{}的原有配置，保存接口后生效。',
        mode === 'edit' ? labels.edit : labels.image_to_image,
        mode === 'edit' ? labels.image_to_image : labels.edit,
      ),
      confirmLabel: tr('确认共用'),
      onConfirm: apply,
    });
  }
  return (
    <>
      <fieldset className="capability-set" aria-label={tr('媒体能力')}>
        <legend>
          {tr('媒体能力')} <small>{tr('可多选')}</small>
        </legend>
        {actions.map((a) => {
          if (a === 'edit') return null;
          const reference = a === 'image_to_image';
          const Icon = operationIcon(a);
          return (
            <button
              type="button"
              key={a}
              className={reference ? 'reference-action' : undefined}
              aria-pressed={reference ? !!mode : active.includes(a)}
              onClick={() => change(reference ? toggleReferences(draft) : toggleAction(draft, a))}
            >
              <Icon size={14} />
              {reference ? tr('图生图 / 图片编辑') : labels[a]}
            </button>
          );
        })}
      </fieldset>
      {mode && (
        <div className="form-grid reference-mode">
          <Choice
            label={tr('参考图接口')}
            value={mode}
            set={chooseMode}
            options={{
              shared: tr('共用接口'),
              separate: tr('单独配置图片编辑接口'),
              image_to_image: tr('仅图生图'),
              edit: tr('仅图片编辑'),
            }}
          />
          <p className="field-help">
            {mode === 'shared'
              ? tr('两项能力共用下方设置。若服务商只支持其中一项，请单独选择。')
              : mode === 'separate'
                ? tr('两项能力各自设置。路径相同时也可以使用不同的模型和上传格式。')
                : tr('仅启用所选能力。确认服务商支持两项能力后，再选择共用或单独配置。')}
          </p>
        </div>
      )}
      {formActions(draft).map((a) => {
        const op = getOperation(p, a);
        return op ? (
          <OperationFields
            key={a}
            p={p}
            a={a}
            name={formLabel(draft, a)}
            op={op}
            change={(patch) => change(updateDraftOperation(draft, a, patch))}
          />
        ) : null;
      })}
      <details className="extra defaults-extra">
        <summary>
          <ChevronDown size={16} />
          {tr('媒体默认值与超时')}
        </summary>
        <div className="form-grid">
          {groups.includes('images') && (
            <>
              <Field
                label={tr('图片尺寸')}
                value={p.images?.size ?? '1024x1024'}
                set={(size) => update({ images: { ...p.images, size } })}
              />
              <NumberField
                label={tr('单次最多生成图片数')}
                min={1}
                max={4}
                value={p.images?.max_count ?? 1}
                set={(max_count) => update({ images: { ...p.images, max_count } })}
              />
              <Choice
                label={tr('图片响应格式')}
                value={p.images?.response_format ?? 'url'}
                options={{
                  omit: tr('不指定 · 自动识别'),
                  url: tr('图片链接 · URL'),
                  b64_json: tr('图片数据 · Base64'),
                }}
                set={(response_format) => update(setImageFormat(p, response_format))}
              />
            </>
          )}
          {groups.includes('videos') && (
            <>
              {p.videos?.sizes ? (
                <Choice
                  label={tr('视频尺寸')}
                  value={p.videos.size ?? '1280x720'}
                  options={Object.fromEntries(p.videos.sizes.map((v) => [v, v]))}
                  set={(size) => update({ videos: { ...p.videos, size } })}
                />
              ) : (
                <Field
                  label={tr('视频尺寸')}
                  value={p.videos?.size ?? '1280x720'}
                  set={(size) => update({ videos: { ...p.videos, size } })}
                />
              )}
              {p.videos?.durations ? (
                <Choice
                  label={tr('视频时长（秒）')}
                  value={String(p.videos.duration ?? 5)}
                  options={Object.fromEntries(p.videos.durations.map((v) => [v, String(v)]))}
                  set={(v) => update({ videos: { ...p.videos, duration: Number(v) } })}
                />
              ) : (
                <NumberField
                  label={tr('视频时长（秒）')}
                  min={0.001}
                  max={3600}
                  step="any"
                  value={p.videos?.duration ?? 5}
                  set={(duration) => update({ videos: { ...p.videos, duration } })}
                />
              )}
            </>
          )}
          {active.includes('speech') && (
            <>
              <Field
                label={tr('音色 ID')}
                value={p.audio?.voice ?? 'default'}
                set={(voice) => update({ audio: { ...p.audio, voice } })}
              />
              <NumberField
                label={tr('语速')}
                min={0.25}
                max={4}
                step="any"
                value={p.audio?.speed ?? 1}
                set={(speed) => update({ audio: { ...p.audio, speed } })}
              />
            </>
          )}
          {(active.includes('audio') || active.includes('music')) && (
            <NumberField
              label={tr('音频时长（秒）')}
              min={0.001}
              max={3600}
              step="any"
              value={p.audio?.duration ?? 10}
              set={(duration) => update({ audio: { ...p.audio, duration } })}
            />
          )}
          <NumberField
            label={tr('请求超时（秒）')}
            min={10}
            max={3600}
            value={p.timeout ?? 660}
            set={(timeout) => update({ timeout })}
          />
        </div>
      </details>
    </>
  );
}
