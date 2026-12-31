import {
  type Action,
  acceptsImages,
  actions,
  imageField,
  validImageField,
} from '../src/core/capabilities.js';
import type { ConfigInput } from '../src/core/config.js';
import { envPattern, route, validBase, validHeader, validName } from '../src/core/routes.js';
import { tr } from './i18n.js';
export type Profile = ConfigInput['profiles'][string];
export type Op = NonNullable<NonNullable<Profile['images']>['generate']>;
export type Poll = NonNullable<Op['poll']>;
export type Auth = NonNullable<Profile['auth']>;
export type Document = ConfigInput;
export type ReferenceMode = 'shared' | 'separate' | 'image_to_image' | 'edit';
export interface Draft {
  original?: string;
  template: string;
  name: string;
  profile: Profile;
  active: Action[];
  // 只在表单内记录用户的选择，仍保存两个独立的 MCP 能力。
  referenceMode?: ReferenceMode;
}
// 用 getter 让语言切换后立即生效，避免模块加载时就把文案固定为某一种语言。
export const labels = {
  get image() {
    return tr('文生图');
  },
  get image_to_image() {
    return tr('图生图');
  },
  get edit() {
    return tr('图片编辑');
  },
  get video() {
    return tr('文生视频');
  },
  get image_video() {
    return tr('图生视频');
  },
  get speech() {
    return tr('语音合成');
  },
  get audio() {
    return tr('音效生成');
  },
  get music() {
    return tr('音乐生成');
  },
} satisfies Record<Action, string>;
export { actions };
export const routes = {
  image: ['images', 'generate', 'images/generations'],
  image_to_image: ['images', 'from_image', 'images/edits'],
  edit: ['images', 'edit', 'images/edits'],
  video: ['videos', 'generate', 'videos/generations'],
  image_video: ['videos', 'from_image', 'videos/from-image'],
  speech: ['audio', 'speech', 'audio/speech'],
  audio: ['audio', 'generate', 'audio/generations'],
  music: ['audio', 'music', 'music/generations'],
} as const;
export const templates: Record<string, string> = {
  get custom() {
    return tr('自定义 · OpenAI 兼容');
  },
  get openai() {
    return tr('OpenAI · 图片');
  },
  get mengma() {
    return tr('梦马 · 图片');
  },
  get gemini() {
    return tr('Gemini · 图片');
  },
  get flux() {
    return tr('FLUX · 图片');
  },
  get runway() {
    return tr('Runway · 视频');
  },
  get elevenlabs() {
    return tr('ElevenLabs · 音频');
  },
};
export const envName = (name: string) =>
  `${name.trim().toUpperCase().replaceAll('-', '_') || 'MEDIA'}_API_KEY`;
export function getOperation(p: Profile, a: Action): Op | undefined {
  const [group, slot] = routes[a];
  const data = p[group] as Partial<Record<typeof slot, Op | null>> | undefined;
  return data?.[slot] ?? undefined;
}
export function updateOperation(p: Profile, a: Action, patch: Partial<Op>): Profile {
  const [group, slot, path] = routes[a];
  const initial: Op = acceptsImages(a) ? { path, transport: 'multipart' } : { path };
  const settings = p[group] ?? (group === 'images' ? { response_format: 'omit' } : {});
  return { ...p, [group]: { ...settings, [slot]: { ...(getOperation(p, a) ?? initial), ...patch } } };
}
// 同一路径可能有不同的上传模板、模型或轮询协议，只有完整配置一致时才自动合并。
export function differentReferences(p: Profile) {
  const from = p.images?.from_image;
  const edit = p.images?.edit;
  return !!from && !!edit && JSON.stringify(from) !== JSON.stringify(edit);
}
export function referenceMode(d: Draft): ReferenceMode | undefined {
  const from = d.active.includes('image_to_image');
  const edit = d.active.includes('edit');
  if (!from) return edit ? 'edit' : undefined;
  if (!edit) return 'image_to_image';
  if (d.referenceMode === 'separate' || d.referenceMode === 'shared') return d.referenceMode;
  return differentReferences(d.profile) ? 'separate' : 'shared';
}
export function setReferenceMode(d: Draft, mode: ReferenceMode): Draft {
  const { from_image, edit } = d.profile.images ?? {};
  const source = (referenceMode(d) === 'edit' ? edit : from_image) ??
    edit ?? {
      path: routes.image_to_image[2],
      transport: 'multipart',
    };
  const images: NonNullable<Profile['images']> = { ...(d.profile.images ?? { response_format: 'omit' }) };
  if (mode !== 'edit' && (!from_image || mode === 'shared')) images.from_image = structuredClone(source);
  if (mode !== 'image_to_image' && (!edit || mode === 'shared')) images.edit = structuredClone(source);
  const active = actions.filter((a) => {
    if (a === 'image_to_image') return mode !== 'edit';
    if (a === 'edit') return mode !== 'image_to_image';
    return d.active.includes(a);
  });
  return { ...d, active, referenceMode: mode, profile: { ...d.profile, images } };
}
export function toggleReferences(d: Draft): Draft {
  const mode = referenceMode(d);
  if (!mode) return setReferenceMode(d, d.referenceMode ?? 'shared');
  return {
    ...d,
    referenceMode: mode,
    active: d.active.filter((a) => a !== 'image_to_image' && a !== 'edit'),
  };
}
export function formActions(d: Draft) {
  return referenceMode(d) === 'shared' ? d.active.filter((a) => a !== 'edit') : d.active;
}
export function formLabel(d: Draft, a: Action) {
  return a === 'image_to_image' && referenceMode(d) === 'shared' ? tr('图生图 / 图片编辑') : labels[a];
}
export function updateDraftOperation(d: Draft, a: Action, patch: Partial<Op>): Draft {
  let profile = updateOperation(d.profile, a, patch);
  if ((a === 'image_to_image' || a === 'edit') && referenceMode(d) === 'shared')
    profile = updateOperation(profile, a === 'edit' ? 'image_to_image' : 'edit', structuredClone(patch));
  return { ...d, profile };
}
// Compact image examples omit size or n. Preserve those omissions when changing the format.
export function setImageFormat(
  p: Profile,
  response_format: NonNullable<Profile['images']>['response_format'],
): Profile {
  let next: Profile = { ...p, images: { ...p.images, response_format } };
  for (const a of ['image', 'image_to_image', 'edit'] as const) {
    const body = getOperation(p, a)?.body;
    if (
      body?.model !== '{{model}}' ||
      body.prompt !== '{{prompt}}' ||
      !Object.entries(body).every(
        ([k, v]) => ['model', 'prompt', 'size', 'n', 'response_format'].includes(k) && v === `{{${k}}}`,
      )
    )
      continue;
    const updated = { ...body };
    if (response_format === 'omit') delete updated.response_format;
    else updated.response_format = '{{response_format}}';
    next = updateOperation(next, a, { body: updated });
  }
  return next;
}
export function toggleAction(d: Draft, a: Action): Draft {
  if (d.active.includes(a)) return { ...d, active: d.active.filter((key) => key !== a) };
  // Reuse an existing upload protocol only on the first explicit opt-in. Keep the routes independent.
  const source =
    a === 'image_to_image' && !getOperation(d.profile, a) && d.active.includes('edit')
      ? getOperation(d.profile, 'edit')
      : undefined;
  return {
    ...d,
    profile: updateOperation(d.profile, a, source ? { transport: 'json', ...structuredClone(source) } : {}),
    active: actions.filter((key) => d.active.includes(key) || a === key),
  };
}
export const capabilities = (p: Profile) => actions.filter((a) => getOperation(p, a));
// 只在加载时推断一次。编辑过程中即使两个路径暂时相同，也不主动收起独立面板。
function initialDraft(draft: Draft): Draft {
  return { ...draft, referenceMode: referenceMode(draft) };
}
export function createDraft(config: Document | null, template = 'custom', preset?: Profile): Draft {
  const base = preset ? template : 'studio';
  let name = base;
  for (let n = 2; config && Object.hasOwn(config.profiles, name); n++) name = `${base}_${n}`;
  const profile = preset
    ? structuredClone(preset)
    : updateOperation({ base_url: '', auth: { type: 'bearer' } }, 'image', {});
  if (profile.auth) delete profile.auth.key_env;
  return initialDraft({ template, name, profile, active: capabilities(profile) });
}
export function editDraft(config: Document, name: string): Draft {
  const profile = structuredClone(config.profiles[name]);
  if (!profile || !Object.hasOwn(config.profiles, name)) throw Error(tr('所选接口已不存在。'));
  return initialDraft({ original: name, template: '', name, profile, active: capabilities(profile) });
}
/** Strip only a known multi-segment operation suffix, never a custom single segment. */
export function normalizedBase(p: Profile, active: Action[]) {
  const raw = p.base_url.trim();
  if (!validBase(raw)) return raw;
  const full = raw.replace(/\/+$/, '');
  for (const a of active) {
    const path = routes[a][2];
    if (getOperation(p, a)?.path.replace(/^\//, '') === path && full.endsWith(`/${path}`)) {
      const base = full.slice(0, -path.length - 1);
      if (validBase(base)) return base;
    }
  }
  return raw;
}
export function routePreview(
  p: Profile,
  a: Action,
  base = normalizedBase(p, capabilities(p)),
  model?: string,
) {
  const op = getOperation(p, a);

  if (!op || !validBase(base) || !route(op.path.trim())) return '';
  const path = op.path
    .trim()
    .replace(/^\//, '')
    .replace('{model}', model || op.model || p.model || '{model}')
    .replace('{voice}', p.audio?.voice ?? 'default');
  return `${base.replace(/\/+$/, '')}/${path}`;
}
export function providers(config: Document, a: Action) {
  return Object.keys(config.profiles).filter((name) => {
    const p = config.profiles[name];
    return p && getOperation(p, a);
  });
}
function reconcile(previous: Document, next: Document, old?: string, name?: string) {
  const defaults = { ...previous.defaults };
  for (const a of actions) {
    const supported = providers(next, a);
    if (old && defaults[a] === old && name) defaults[a] = name;
    if (defaults[a] && !supported.includes(defaults[a])) delete defaults[a];
    if (!defaults[a] && supported.length > 1 && !supported.includes(next.default)) {
      const prior = providers(previous, a);
      const preferred = prior.length === 1 ? prior[0] : prior.find((p) => p === previous.default);
      if (preferred && supported.includes(preferred)) defaults[a] = preferred;
    }
  }
  if (previous.defaults || Object.keys(defaults).length) next.defaults = defaults;
  return next;
}
export function removeProfile(cfg: Document, name: string): Document | null {
  const profiles = { ...cfg.profiles };
  delete profiles[name];
  const first = Object.keys(profiles)[0];
  if (!first) return null;
  return reconcile(cfg, { ...cfg, profiles, default: cfg.default === name ? first : cfg.default });
}

function cleanProfile(d: Draft, original?: Profile) {
  const p = structuredClone(d.profile);
  if (p.base_url !== original?.base_url) p.base_url = normalizedBase(p, d.active);
  if (!validBase(p.base_url))
    throw Error(
      tr('请填写有效的 API 基础地址。远程接口需使用 HTTPS，本机可用 HTTP，地址不能包含密钥或查询参数。'),
    );
  if (p.model !== undefined) p.model = p.model.trim();
  if (p.auth?.type === 'header' && !validHeader(p.auth.header ?? 'X-API-Key'))
    throw Error(tr('请填写有效的认证请求头名称，例如 X-API-Key。'));
  if (p.auth?.key_env != null && !envPattern.test(p.auth.key_env))
    throw Error(tr('请填写环境变量名，如 MEDIA_API_KEY。密钥请填在系统凭据库的 API Key 栏。'));
  if (!d.active.length) throw Error(tr('请至少选择一项媒体能力。'));
  for (const group of ['images', 'videos', 'audio'] as const) {
    if (!d.active.some((a) => routes[a][0] === group)) delete p[group];
  }
  for (const a of actions) {
    const op = getOperation(p, a);
    if (!op) continue;
    if (!d.active.includes(a)) {
      const [group, slot] = routes[a];
      const settings = p[group];
      if (settings) Reflect.deleteProperty(settings, slot);
      continue;
    }
    const allowed = new Set([op.model ?? p.model, ...(op.models ?? [])]);
    if (op.model_settings?.some((s) => !allowed.has(s.model)))
      throw Error(
        tr('{}仍有已移除模型的独立配置。请恢复模型，或在接口 JSON 中同步修改 model_settings。', labels[a]),
      );
    op.path = op.path.trim();
    if (!route(op.path) || op.path.length > 512)
      throw Error(tr('{}的请求路径应为相对路径，请将域名放在 API 基础地址中。', labels[a]));
    if (op.poll) {
      if (!route(op.poll.path, true))
        throw Error(tr('{}的轮询路径需要包含一个 {id}，例如 jobs/{id}。', labels[a]));
      if ((op.poll.interval ?? 3) >= (p.timeout ?? 660))
        throw Error(tr('{}的轮询间隔应小于请求超时。', labels[a]));
      if (op.poll.ready?.length === 0) throw Error(tr('{}需要至少一个成功状态。', labels[a]));
    }
    if ((a === 'image_to_image' && op.transport === 'multipart') || op.image_encoding) {
      const field = imageField(op.image_field, op.image_encoding, 1);
      if (!validImageField(field) || Object.hasOwn(op.params ?? {}, field))
        throw Error(
          tr('{}的参考图字段名无效或与已有参数重名。请使用 image、images 或接口指定的字段名。', labels[a]),
        );
    }
    if (acceptsImages(a) && op.transport !== 'multipart' && !op.body && !op.image_encoding)
      throw Error(tr('{}需要指定参考图格式，或在接口 JSON 中添加图片模板。', labels[a]));
  }
  return p;
}
export function saveDraft(cfg: Document | null, d: Draft): Document {
  const name = d.name.trim();
  if (!validName(name))
    throw Error(tr('接口名称须以英文字母开头，只能含字母、数字、下划线和短横线，最多 48 位。'));
  if (cfg && name !== d.original && Object.hasOwn(cfg.profiles, name))
    throw Error(tr('此接口名称已存在，请换一个名称。'));
  const p = cleanProfile(d, d.original ? cfg?.profiles[d.original] : undefined);
  if (!cfg) return { version: 2, default: name, profiles: { [name]: p } };
  const profiles: Document['profiles'] = {};
  for (const [key, value] of Object.entries(cfg.profiles)) {
    if (key === d.original) profiles[name] = p;
    else profiles[key] = value;
  }
  if (!d.original) profiles[name] = p;
  return reconcile(
    cfg,
    { ...cfg, profiles, default: cfg.default === d.original ? name : cfg.default },
    d.original,
    name,
  );
}

// 单接口 JSON 仅替换选中的接口，保留同级配置并清理已移除能力的默认路由。
export function replaceProfile(cfg: Document, name: string, text: string): Document {
  let profile: Profile;
  try {
    profile = JSON.parse(text);
  } catch {
    throw Error(tr('JSON 格式有误。请检查引号、括号和逗号。'));
  }
  if (
    !Object.hasOwn(cfg.profiles, name) ||
    !profile ||
    typeof profile.base_url !== 'string' ||
    !validBase(profile.base_url)
  )
    throw Error(tr('请填写当前接口的 JSON 对象，包含有效的 base_url。'));
  return reconcile(cfg, { ...cfg, profiles: { ...cfg.profiles, [name]: profile } });
}
