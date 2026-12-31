import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  type Action,
  acceptsImages,
  actions,
  arrayImageVariables,
  imageEncodings,
  imageField,
  imageFieldPattern,
  inputCapacity,
  type Medium,
  medium,
  namesIn,
  validImageField,
  validSize,
} from './capabilities.js';
import { fail, MiB, Problem, requireThat, SERVICE } from './errors.js';
import { DEFAULT_HISTORY_DAYS, MAX_HISTORY_DAYS } from './limits.js';

import { envPattern, pathModelPattern, route, validBase, validHeader, validName } from './routes.js';

export { maxInputImages } from './capabilities.js';
export { type Action, actions, type Medium, medium };

const name = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/)
  .refine(validName);
const nonempty = z
  .string()
  .max(512)
  .refine((v) => v.trim().length > 0);
const modelId = z
  .string()
  .max(256)
  .refine((value) => !/\p{Cc}/u.test(value));
const baseUrl = z.string().max(2048).refine(validBase);
const relative = z
  .string()
  .max(512)
  .regex(/^[A-Za-z0-9_-]{1,64}(?:\/[A-Za-z0-9_-]{1,64})*$/)
  .refine((s) => !s.split('/').some((part) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(part)));
export function sizeOf(value: string): [number, number] {
  requireThat(validSize(value), 'Use WIDTHxHEIGHT, 64 to 4096 pixels per side.', 'size');
  const [w = 0, h = 0] = value.split('x').map(Number);
  return [w, h];
}
const size = z.string().refine(validSize);
const auth = z.strictObject({
  type: z.enum(['bearer', 'header', 'none']).default('bearer'),
  header: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_-]{0,79}$/)
    .refine(validHeader)
    .default('X-API-Key'),
  key_env: z.string().regex(envPattern).nullish(),
});
const jobPath = nonempty.refine((v) => route(v, true));
const pollSchema = z
  .strictObject({
    path: jobPath,
    id: nonempty.default('id'),
    state: nonempty.default('status'),
    ready: z.array(nonempty).min(1).default(['succeeded', 'completed']),
    failed: z.array(nonempty).default(['failed', 'cancelled', 'canceled', 'error']),
    interval: z.number().min(1).max(120).default(3),
    progress: nonempty.optional(),
    progress_scale: z.enum(['percent', 'fraction']).default('percent'),
    routing: z.enum(['fixed', 'bfl']).default('fixed'),
    cancel: z
      .strictObject({ path: jobPath, method: z.enum(['DELETE', 'POST']).default('DELETE') })
      .optional(),
    content_path: jobPath.optional(),
  })
  .refine((v) => !v.ready.some((k) => v.failed.includes(k)));
export type Poll = z.infer<typeof pollSchema>;
const resultMap = z.strictObject({
  url: z.string().max(512).default('data.*.url'),
  base64: z.string().max(512).default('data.*.b64_json'),
});
const parameter = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('number'),
    min: z.number().optional(),
    max: z.number().optional(),
    default: z.number().optional(),
  }),
  z.strictObject({ type: z.literal('boolean'), default: z.boolean().optional() }),
  z.strictObject({
    type: z.literal('string'),
    choices: z.array(nonempty).min(1).optional(),
    default: nonempty.optional(),
  }),
]);
const responseFormat = z.enum(['url', 'b64_json', 'omit']);
const modelSettings = z.strictObject({
  model: modelId.min(1),
  enabled: z.boolean().optional(),
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(48)
        .regex(/^[^\p{Cc}]+$/u),
    )
    .max(16)
    .optional(),
  size: size.optional(),
  sizes: z.array(size).min(1).max(64).optional(),
  max_count: z.int().min(1).max(4).optional(),
  max_input_images: z.int().min(1).max(4).optional(),
  voice: nonempty.optional(),
  voices: z.array(nonempty).min(1).max(128).optional(),
  response_format: responseFormat.optional(),
  cost_usd: z.number().nonnegative().max(100000).nullable().optional(),
  prompt_max: z.int().min(1).max(12000).optional(),
});
const opSchema = z.strictObject({
  model_settings: z.array(modelSettings).max(129).optional(),
  path: nonempty.refine((v) => route(v)),
  transport: z.enum(['json', 'multipart']).default('json'),
  model: modelId.optional(),
  models: z.array(modelId.min(1)).max(128).optional(),
  body: z.record(z.string(), z.json()).nullish(),
  image_field: z.string().regex(imageFieldPattern).default('auto'),
  image_encoding: z.enum(imageEncodings).optional(),
  max_input_images: z.int().min(1).max(4).optional(),
  result: resultMap.prefault({}),
  poll: pollSchema.nullish(),
  params: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,47}$/), parameter).default({}),
  idempotency_header: z.enum(['Idempotency-Key', 'X-Idempotency-Key']).optional(),
  cost_usd: z.number().nonnegative().max(100000).optional(),
  prompt_max: z.int().min(1).max(12000).optional(),
  duration_range: z.tuple([z.number().positive(), z.number().positive().max(3600)]).optional(),
});
export type Operation = z.infer<typeof opSchema>;
const imageSchema = z
  .strictObject({
    generate: opSchema.nullish(),
    from_image: opSchema.nullish(),
    edit: opSchema.nullish(),
    response_format: responseFormat.default('url'),
    size: size.default('1024x1024'),
    max_count: z.int().min(1).max(4).default(1),
  })
  .refine((v) => Boolean(v.generate || v.from_image || v.edit));
const videoSchema = z
  .strictObject({
    generate: opSchema.optional(),
    from_image: opSchema.optional(),
    size: size.default('1280x720'),
    duration: z.number().positive().max(3600).default(5),
    fps: z.int().min(1).max(120).optional(),
    durations: z.array(z.number().positive().max(3600)).nonempty().optional(),
    sizes: z.array(size).nonempty().optional(),
    max_mb: z.int().min(1).max(8192).default(1024),
  })
  .refine(
    (v) =>
      Boolean(v.generate || v.from_image) &&
      (!v.durations || v.durations.includes(v.duration)) &&
      (!v.sizes || v.sizes.includes(v.size)),
  );
const audioSchema = z
  .strictObject({
    generate: opSchema.optional(),
    speech: opSchema.optional(),
    music: opSchema.optional(),
    voice: nonempty.default('default'),
    speed: z.number().min(0.25).max(4).default(1),
    duration: z.number().positive().max(3600).default(10),
    max_mb: z.int().min(1).max(2048).default(256),
  })
  .refine((v) => Boolean(v.generate || v.speech || v.music));
export const connectionFields = {
  base_url: baseUrl,
  auth: auth.prefault({}),
  headers: z
    .record(
      z.string().regex(/^(?:X-Runway-Version|X-API-Version|Prefer)$/),
      z.string().regex(/^[A-Za-z0-9_.,= -]{1,128}$/),
    )
    .default({}),
};
const profileSchema = z
  .strictObject({
    base_url: connectionFields.base_url,
    model: modelId.default(''),
    auth: connectionFields.auth,
    headers: connectionFields.headers,
    images: imageSchema.optional(),
    videos: videoSchema.optional(),
    audio: audioSchema.optional(),
    timeout: z.int().min(10).max(3600).default(660),
    max_concurrency: z.int().min(1).max(32).optional(),
    task_ttl: z.int().min(60).max(604800).optional(),
  })
  .refine((p) => Boolean(p.images || p.videos || p.audio));
export type Profile = z.infer<typeof profileSchema>;
const money = z
  .number()
  .nonnegative()
  .max(100000000)
  .refine((v) => Number(v.toFixed(6)) === v);
const structure = z.strictObject({
  budget: z
    .strictObject({
      per_request_usd: money.optional(),
      daily_usd: money.optional(),
      monthly_usd: money.optional(),
      max_count: z.int().min(1).max(4).optional(),
      max_duration_seconds: z.number().positive().max(3600).optional(),
    })
    .optional(),
  version: z.union([z.literal(1), z.literal(2)]).default(1),
  default: name,
  defaults: z.partialRecord(z.enum(actions), name).default({}),
  profiles: z.record(name, profileSchema),
  output: relative.default('art_source/images'),
  outputs: z
    .strictObject({
      video: relative.default('art_source/videos'),
      audio: relative.default('art_source/audio'),
    })
    .prefault({}),
  max_concurrency: z.int().min(1).max(32).default(4),
  history_days: z.int().min(0).max(MAX_HISTORY_DAYS).default(DEFAULT_HISTORY_DAYS),
});
export type Config = z.infer<typeof structure>;
/** Preserve omitted defaults and original provider templates when editing a file. */
export type ConfigInput = z.input<typeof structure>;
export function operation(p: Profile, a: Action) {
  return {
    image: p.images?.generate,
    image_to_image: p.images?.from_image,
    edit: p.images?.edit,
    video: p.videos?.generate,
    image_video: p.videos?.from_image,
    speech: p.audio?.speech,
    audio: p.audio?.generate,
    music: p.audio?.music,
  }[a];
}
export function outputFor(cfg: Config, kind: Medium) {
  return kind === 'image' ? cfg.output : cfg.outputs[kind];
}
export function schema() {
  return z.toJSONSchema(structure, { io: 'input', reused: 'ref', target: 'draft-2020-12' });
}
export function configPath(value = process.env.MEDIA_API_CONFIG) {
  const filename =
    value?.replace(/^~[\\/]/, `${homedir()}/`) || join(homedir(), '.config', SERVICE, 'config.json');
  requireThat(
    isAbsolute(filename) &&
      !/^[/\\]{2}/.test(filename) &&
      !filename.includes('\0') &&
      (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(filename)),
    'MEDIA_API_CONFIG must be an absolute local path.',
  );
  return resolve(filename);
}
export function starter(base_url: string, model: string, profile = 'default', type = 'bearer') {
  return {
    version: 1,
    default: profile,
    output: 'art_source/images',
    profiles: {
      [profile]: {
        base_url,
        model,
        auth: { type },
        images: {
          size: '1024x1024',
          max_count: 1,
          response_format: 'url',
          generate: { path: 'images/generations' },
          from_image: { path: 'images/edits', transport: 'multipart' },
          edit: { path: 'images/edits', transport: 'multipart' },
        },
      },
    },
  };
}
function validate(p: Profile, a: Action, op: Operation) {
  const kind = medium(a);
  const hasImages = acceptsImages(a);
  if (op.max_input_images !== undefined)
    requireThat(
      op.max_input_images <= inputCapacity(op, a),
      'Invalid max_input_images for this operation or template.',
    );
  requireThat(
    !op.path.includes('{voice}') || (a === 'speech' && /^[A-Za-z0-9_-]{1,128}$/.test(p.audio?.voice ?? '')),
    'Invalid voice path or default voice ID.',
  );
  requireThat(
    !op.path.includes('{model}') || modelsFor(p, op).every((m) => pathModelPattern.test(m)),
    'Invalid path model ID.',
  );
  if (op.duration_range) {
    const duration =
      kind === 'video'
        ? p.videos?.duration
        : kind === 'audio' && a !== 'speech'
          ? p.audio?.duration
          : undefined;
    requireThat(
      duration && op.duration_range[0] <= duration && duration <= op.duration_range[1],
      'Invalid duration range or default.',
    );
  }
  if (p.auth.type === 'header')
    requireThat(
      !Object.keys(p.headers).some((k) => k.toLowerCase() === p.auth.header.toLowerCase()) &&
        op.idempotency_header?.toLowerCase() !== p.auth.header.toLowerCase(),
      'Invalid conflicting authentication header.',
    );
  if (op.poll) {
    requireThat(
      op.poll.routing !== 'bfl' || op.poll.path === 'get_result?id={id}',
      'Invalid BFL result path.',
    );
    requireThat(op.poll.interval < p.timeout, 'Invalid poll.interval. Keep it below the profile timeout.');
    requireThat(
      op.poll.content_path || op.result.url.trim() || op.result.base64.trim(),
      'Invalid result. Supply a URL, Base64 mapping or content_path.',
    );
  }
  const vars = namesIn(op.body);
  const imageVars = ['image', 'data_uri', ...arrayImageVariables];
  const allowed = new Set(['prompt', 'model']);
  if (kind !== 'audio') for (const k of ['size', 'width', 'height']) allowed.add(k);
  if (kind === 'image') {
    allowed.add('n');
    requireThat(
      !vars.has('response_format') || p.images?.response_format !== 'omit',
      'Invalid response_format. Remove the omitted variable.',
    );
    allowed.add('response_format');
  } else if (a === 'speech') for (const k of ['text', 'speed', 'voice']) allowed.add(k);
  else {
    allowed.add('duration');
    allowed.add('duration_ms');
    if (kind === 'video' && p.videos?.fps) allowed.add('fps');
  }
  if (op.image_encoding) {
    requireThat(
      hasImages && op.transport === 'json' && !op.body,
      'Invalid image_encoding. Use a JSON image input without a custom body.',
    );
  }
  if (op.image_encoding || (a === 'image_to_image' && op.transport === 'multipart')) {
    const field = imageField(op.image_field, op.image_encoding, 1);
    requireThat(
      validImageField(field) &&
        !Object.hasOwn(op.params, field) &&
        !Object.hasOwn(op.body ?? {}, field) &&
        !Object.hasOwn(op.body ?? {}, imageField(op.image_field, op.image_encoding, 2)),
      'Invalid or conflicting image_field.',
    );
  }
  if (hasImages && op.transport === 'json' && !op.image_encoding) {
    requireThat(
      imageVars.some((k) => vars.has(k)),
      'Invalid JSON image input. Set image_encoding or include image data in a template value.',
    );
    for (const k of [...imageVars, 'image_mime']) allowed.add(k);
  }
  for (const [key, param] of Object.entries(op.params)) {
    requireThat(
      !/^(api_key|apikey|authorization|access_token|password|constructor|prototype|__proto__)$/.test(key) &&
        !allowed.has(key) &&
        (!op.body || vars.has(key)),
      'Invalid custom parameter.',
    );
    if (param.type === 'number')
      requireThat(
        (param.min ?? -Infinity) <= (param.max ?? Infinity) &&
          (param.default === undefined ||
            (param.default >= (param.min ?? -Infinity) && param.default <= (param.max ?? Infinity))),
        'Invalid number range.',
      );
    if (param.type === 'string' && param.choices && param.default)
      requireThat(param.choices.includes(param.default), 'Invalid parameter choice.');
    allowed.add(key);
  }
  requireThat(
    !op.body || vars.has('prompt') || (a === 'speech' && vars.has('text')),
    'Invalid template. Include {{prompt}} in a value.',
  );
  for (const key of vars)
    requireThat(allowed.has(key), 'Invalid configuration. Unknown template variable.');
}
export function parseConfig(input: unknown): Config {
  const result = structure.safeParse(input);
  if (!result.success) {
    const safe = new Set(
      'budget per_request_usd daily_usd monthly_usd max_count max_duration_seconds max_concurrency default version profiles auth base_url header key_env type path body timeout task_ttl model output outputs images videos audio size idempotency_header model_settings sizes voices tags enabled poll result ready failed state generate from_image image_encoding image_field edit speech music params'.split(
        ' ',
      ),
    );
    const at = result.error.issues[0]?.path.filter((k) => safe.has(String(k))).join('.') || 'root';
    fail(`Invalid local configuration near ${at}. Check schema and examples.`);
  }
  const cfg = result.data;
  requireThat(Object.hasOwn(cfg.profiles, cfg.default), 'Invalid default profile.');
  for (const profile of Object.values(cfg.profiles))
    for (const action of actions) {
      const op = operation(profile, action);
      if (!op) continue;
      validate(profile, action, op);
      if (op.model_settings?.length) validateModelSettings(profile, action, op);
    }
  for (const a of actions) {
    const key = cfg.defaults[a];
    if (key) {
      const p = cfg.profiles[key];
      requireThat(Object.hasOwn(cfg.profiles, key) && p && operation(p, a), 'Invalid default capability.');
    }
  }
  return cfg;
}
export const CONFIG_LIMIT = 4 * MiB;
export async function readConfigText(path: string) {
  const info = await lstat(path);
  requireThat(info.isFile() && info.size <= CONFIG_LIMIT, 'Invalid configuration size or file.');
  const handle = await open(path, 'r');
  try {
    const st = await handle.stat();
    requireThat(st.isFile() && st.size <= CONFIG_LIMIT, 'Invalid configuration size or file.');
    const data = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    requireThat(offset === st.size, 'Local configuration changed while reading.');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, offset));
  } finally {
    await handle.close();
  }
}
export async function loadConfig(path = configPath()): Promise<Config> {
  try {
    const data = await readConfigText(path);
    return parseConfig(JSON.parse(data.replace(/^\uFEFF/, '')));
  } catch (e) {
    if (e instanceof Problem) throw e;
    fail('Cannot read local configuration. Run media-api-mcp-ts init or check UTF-8 JSON.');
  }
}
export interface Selection {
  profile?: string;
  provider?: string;
  model?: string;
}
export type SelectionReason =
  | 'explicit_profile_model'
  | 'explicit_profile'
  | 'explicit_model'
  | 'capability_default'
  | 'global_default'
  | 'only_match';
export interface Target {
  settings?: z.infer<typeof modelSettings>;
  selection_reason?: SelectionReason;
  name: string;
  profile: Profile;
  action: Action;
  model: string;
  op: Operation;
}
export function modelsFor(p: Profile, op: Operation) {
  return [...new Set([op.model ?? p.model, ...(op.models ?? [])])].filter(
    (s, _i, all) => s || all.length === 1,
  );
}
// Resolve a fresh view for one operation only. Never mutate shared profiles or extend the allowlist.
export function modelTarget(
  name: string,
  profile: Profile,
  action: Action,
  op: Operation,
  model: string,
): Target {
  const settings = op.model_settings?.find((s) => s.model === model);
  if (!settings) return { name, profile, action, op, model };
  const p = { ...profile };
  const kind = medium(action);
  if (kind === 'image' && p.images)
    p.images = {
      ...p.images,
      size: settings.size ?? p.images.size,
      max_count: settings.max_count ?? p.images.max_count,
      response_format: settings.response_format ?? p.images.response_format,
    };
  if (kind === 'video' && p.videos)
    p.videos = {
      ...p.videos,
      size: settings.size ?? p.videos.size,
      sizes: settings.sizes ?? p.videos.sizes,
    };
  if (action === 'speech' && p.audio) p.audio = { ...p.audio, voice: settings.voice ?? p.audio.voice };
  return {
    name,
    profile: p,
    action,
    model,
    settings,
    op: {
      ...op,
      cost_usd: settings.cost_usd === null ? undefined : (settings.cost_usd ?? op.cost_usd),
      prompt_max: settings.prompt_max ?? op.prompt_max,
      max_input_images: settings.max_input_images ?? op.max_input_images,
    },
  };
}
function validateModelSettings(p: Profile, action: Action, op: Operation) {
  const allowed = new Set(modelsFor(p, op));
  const kind = medium(action);
  const vars = namesIn(op.body);
  for (const s of op.model_settings ?? []) {
    requireThat(
      allowed.delete(s.model),
      'Unknown or duplicate model in model_settings. Check the operation model and models.',
    );
    const effective = modelTarget('', p, action, op, s.model);
    const problem =
      'Invalid model_settings. Check capability, template fields, allowed values and defaults.';
    if (s.max_count !== undefined) requireThat(kind === 'image' && (!op.body || vars.has('n')), problem);
    if (s.response_format !== undefined)
      requireThat(
        kind === 'image' && (!op.body || (vars.has('response_format') && s.response_format !== 'omit')),
        problem,
      );
    if (s.size || s.sizes) {
      const size = kind === 'image' ? effective.profile.images?.size : effective.profile.videos?.size;
      const sizes = s.sizes ?? (kind === 'video' ? p.videos?.sizes : undefined);
      requireThat(
        kind !== 'audio' &&
          size &&
          (!sizes || sizes.includes(size)) &&
          (!op.body || ['size', 'width', 'height'].some((k) => vars.has(k))),
        problem,
      );
    }
    if (s.voice || s.voices) {
      const voice = effective.profile.audio?.voice;
      requireThat(
        action === 'speech' &&
          voice &&
          (!s.voices || s.voices.includes(voice)) &&
          (!op.body || vars.has('voice') || op.path.includes('{voice}')),
        problem,
      );
      if (op.path.includes('{voice}'))
        requireThat(
          [voice, ...(s.voices ?? [])].every((v) => /^[A-Za-z0-9_-]{1,128}$/.test(v)),
          problem,
        );
    }
    if (s.max_input_images !== undefined)
      requireThat(s.max_input_images <= inputCapacity(op, action), problem);
  }
}
export function resolveModel(
  cfg: Config,
  action: Action,
  selection: Selection,
): Target & { selection_reason: SelectionReason } {
  const { profile, provider, model } = selection;
  requireThat(
    !profile || !provider || profile === provider,
    'Conflicting profile and provider.',
    'provider',
  );
  const key = profile || provider;
  const selectionField =
    key && !Object.hasOwn(cfg.profiles, key)
      ? profile
        ? 'profile'
        : 'provider'
      : model
        ? 'model'
        : provider && !profile
          ? 'provider'
          : 'profile';
  const preferred = cfg.defaults[action] ?? cfg.default;
  const matches: Target[] = [];
  for (const [name, p] of Object.entries(cfg.profiles)) {
    if (key && name !== key) continue;
    const op = operation(p, action);
    if (!op) continue;
    const models = modelsFor(p, op);
    if (model && !models.includes(model)) continue;
    matches.push(modelTarget(name, p, action, op, model || models[0] || ''));
  }
  const pick = matches.find((t) => t.name === preferred) ?? (matches.length === 1 ? matches[0] : undefined);
  if (action === 'image_to_image' && matches.length === 0)
    fail(
      'No matching image-to-image model. Enable images.from_image and check media_list_models with capability image_to_image.',
      selectionField,
    );
  requireThat(
    pick,
    'Unknown, unsupported or ambiguous profile/model. Use media_list_models and specify a profile.',
    selectionField,
  );
  requireThat(
    pick.settings?.enabled !== false,
    'The selected model is disabled. Choose an enabled model explicitly.',
    'model',
  );
  const selection_reason: SelectionReason = key
    ? model
      ? 'explicit_profile_model'
      : 'explicit_profile'
    : model
      ? 'explicit_model'
      : pick.name !== preferred
        ? 'only_match'
        : cfg.defaults[action]
          ? 'capability_default'
          : 'global_default';
  return { ...pick, selection_reason };
}
