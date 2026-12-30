import { imageField, inlineImages, isImageArray, namesIn, numberedImages } from '../core/capabilities.js';
import {
  type Action,
  maxInputImages,
  medium,
  type Operation,
  type Poll,
  type Selection,
  sizeOf,
  type Target,
} from '../core/config.js';
import { MiB, requireThat } from '../core/errors.js';
import { encodeJson } from '../core/json.js';

export interface FileInput {
  reference?: { asset_id: string; version: string };
  data: Buffer;
  mime: string;
  extension: string;
}
export interface Generation extends Selection {
  project_dir?: string;
  prompt?: string;
  text?: string;
  images?: string[];
  image?: string;
  n?: number;
  size?: string;
  preview?: boolean;
  wait?: boolean;
  duration?: number;
  fps?: number;
  voice?: string;
  speed?: number;
  params?: Record<string, string | number | boolean>;
}
export interface Prepared {
  body: Buffer;
  contentType: string;
}
export interface Asset {
  position: string;
  inline?: string;
  url?: string;
  file?: string;
}

/** Render only values, once. An isolated placeholder keeps its JSON type. */
export function render(value: unknown, variables: Record<string, unknown>): unknown {
  if (Array.isArray(value)) {
    const result = [];
    for (const item of value) {
      if (item === inlineImages) {
        const parts = variables['images:inline_data'];
        requireThat(Array.isArray(parts), 'Missing inline images.');
        result.push(...parts);
      } else result.push(render(item, variables));
    }
    return result;
  }
  if (value && typeof value === 'object') {
    const entries = [];
    for (const [key, item] of Object.entries(value)) {
      if (item === numberedImages) {
        const images = variables.images;
        requireThat(Array.isArray(images), 'Missing numbered images.');
        for (const [i, image] of images.entries()) entries.push([i ? `${key}_${i + 1}` : key, image]);
      } else entries.push([key, render(item, variables)]);
    }
    return Object.fromEntries(entries);
  }
  if (typeof value !== 'string') return value;
  const get = (key: string) => {
    requireThat(
      Object.hasOwn(variables, key) && variables[key] !== undefined,
      'A required template value is missing.',
    );
    return variables[key];
  };
  const single = /^\{\{([a-z0-9_]+)\}\}$/.exec(value)?.[1];
  return single
    ? get(single)
    : value.replace(/\{\{([a-z0-9_]+)\}\}/g, (_, key: string) => String(get(key)));
}
function customOptions(op: Operation, input: Generation) {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(input.params ?? {}))
    requireThat(Object.hasOwn(op.params, k), 'Unknown parameter. Check media_list_models.', 'params');
  for (const [k, spec] of Object.entries(op.params)) {
    const v = input.params?.[k] ?? spec.default;
    requireThat(typeof v === spec.type, 'Missing or invalid parameter. Check media_list_models.', 'params');
    if (spec.type === 'number')
      requireThat(
        typeof v === 'number' &&
          Number.isFinite(v) &&
          v >= (spec.min ?? -Infinity) &&
          v <= (spec.max ?? Infinity),
        'Number outside model limits.',
        'params',
      );
    if (spec.type === 'string')
      requireThat(
        typeof v === 'string' && v.length <= 2048 && (!spec.choices || spec.choices.includes(v)),
        'Invalid model option.',
        'params',
      );
    out[k] = v;
  }
  return out;
}
const controls = ['size', 'n', 'duration', 'fps', 'voice', 'speed'] as const;
type Control = (typeof controls)[number];
export function controlsFor(op: Operation, action: Action): Control[] {
  const kind = medium(action);
  const vars = namesIn(op.body);
  const has = (...keys: string[]) => !op.body || keys.some((k) => vars.has(k));
  const available: Control[] = [];
  if (kind !== 'audio' && has('size', 'width', 'height')) available.push('size');
  if (kind === 'image' && has('n')) available.push('n');
  if (kind !== 'image' && action !== 'speech' && has('duration', 'duration_ms')) available.push('duration');
  if (kind === 'video' && has('fps')) available.push('fps');
  if (action === 'speech') {
    if (has('voice') || op.path.includes('{voice}')) available.push('voice');
    if (has('speed')) available.push('speed');
  }
  return available;
}
export function validateControls(target: Target, input: Generation) {
  const supported = controlsFor(target.op, target.action);
  for (const field of controls) {
    if (input[field] === undefined || (field === 'n' && input.n === 1) || (field === 'size' && !input.size))
      continue;
    requireThat(
      supported.includes(field),
      `The selected template cannot set ${field}. Check media_list_models.`,
      field,
    );
  }
}
export function effectiveDuration(target: Target, duration?: number) {
  const kind = medium(target.action);
  if (kind === 'image' || target.action === 'speech') return undefined;
  return duration ?? (kind === 'video' ? target.profile.videos?.duration : target.profile.audio?.duration);
}
export function variablesFor(target: Target, input: Generation) {
  const { profile: p, op, action, model } = target;
  const kind = medium(action);
  const prompt = (action === 'speech' ? input.text : input.prompt)?.trim();
  requireThat(
    prompt && prompt.length <= 12000,
    'Supply a prompt or speech text of 1 to 12000 characters.',
    action === 'speech' ? 'text' : 'prompt',
  );
  requireThat(
    !op.prompt_max || prompt.length <= op.prompt_max,
    'Text exceeds the selected provider limit.',
    action === 'speech' ? 'text' : 'prompt',
  );
  const vars: Record<string, unknown> = { model, prompt };
  if (kind !== 'audio') {
    const size = input.size || (kind === 'image' ? p.images?.size : p.videos?.size) || '';
    const [width, height] = sizeOf(size);
    Object.assign(vars, { size, width, height });
    if (kind === 'video')
      requireThat(!p.videos?.sizes || p.videos.sizes.includes(size), 'Unsupported video size.', 'size');
  }
  if (kind === 'image') {
    requireThat(
      !target.settings?.sizes || target.settings.sizes.includes(String(vars.size)),
      'Unsupported image size.',
      'size',
    );
    const n = input.n ?? 1;
    requireThat(
      Number.isInteger(n) && n >= 1 && n <= (p.images?.max_count ?? 1),
      'Invalid image count. Check max_count.',
      'n',
    );
    vars.n = n;
    if (p.images?.response_format !== 'omit') vars.response_format = p.images?.response_format;
  } else if (action === 'speech') {
    const voice = input.voice || p.audio?.voice;
    requireThat(
      !target.settings?.voices || (voice && target.settings.voices.includes(voice)),
      'Unsupported voice.',
      'voice',
    );
    Object.assign(vars, {
      text: prompt,
      voice,
      speed: input.speed ?? p.audio?.speed,
    });
  } else {
    const duration = effectiveDuration(target, input.duration);
    requireThat(duration && duration > 0 && duration <= 3600, 'Invalid duration.', 'duration');
    requireThat(
      !op.duration_range || (duration >= op.duration_range[0] && duration <= op.duration_range[1]),
      'Unsupported duration.',
      'duration',
    );
    vars.duration = duration;
    if (op.body) vars.duration_ms = Math.round(duration * 1000);
    if (kind === 'video') {
      requireThat(
        !p.videos?.durations || p.videos.durations.includes(duration),
        'Unsupported video duration.',
        'duration',
      );
      const fps = input.fps ?? p.videos?.fps;
      if (fps !== undefined) vars.fps = fps;
    }
  }
  return Object.assign(vars, customOptions(op, input));
}
export function validateReferenceCount(target: Target, count: number) {
  const limit = maxInputImages(target.op, target.action);
  requireThat(!limit || count, 'This operation requires a reference image.', 'images');
  requireThat(
    count <= limit,
    limit === 1
      ? 'This template accepts a single image only (max_input_images: 1).'
      : `Too many reference images. Check max_input_images (limit ${limit}).`,
    'images',
  );
}
export async function prepare(target: Target, input: Generation, images: FileInput[]): Promise<Prepared> {
  const { op, action } = target;
  const vars = variablesFor(target, input);
  validateReferenceCount(target, images.length);
  const field = imageField(op.image_field, op.image_encoding, images.length);
  if (images.length && op.transport === 'json') {
    const encoded = images.map((i) => i.data.toString('base64'));
    const uris = () => images.map((i, n) => `data:${i.mime};base64,${encoded[n]}`);
    if (op.image_encoding) {
      const values = op.image_encoding.startsWith('data_uri') ? uris() : encoded;
      vars[field] = isImageArray(op.image_encoding) ? values : values[0];
    } else {
      const dataUris = uris();
      Object.assign(vars, {
        image_mime: images[0]?.mime,
        'images:inline_data': images.map((image, i) => ({
          inlineData: { mimeType: image.mime, data: encoded[i] },
        })),
        images: encoded,
        image: encoded[0],
        data_uri: dataUris[0],
        data_uris: dataUris,
      });
    }
  }
  let body: Record<string, unknown>;
  if (op.body) body = render(op.body, vars) as Record<string, unknown>;
  else {
    const ignore = new Set(['width', 'height', action === 'speech' ? 'prompt' : 'text']);
    body = Object.fromEntries(Object.entries(vars).filter(([k, v]) => !ignore.has(k) && v !== ''));
  }
  if (op.transport === 'json')
    return {
      contentType: 'application/json',
      body: await encodeJson(
        body,
        images.some((i) => i.data.length >= MiB),
      ),
    };
  const form = new FormData();
  for (const [key, value] of Object.entries(body))
    form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
  for (const [i, image] of images.entries())
    form.append(
      field,
      new Blob([new Uint8Array(image.data)], { type: image.mime }),
      `input-${i + 1}.${image.extension}`,
    );
  // Let the platform encode and escape field names and generate a matching boundary.
  const encoded = new Response(form);
  return {
    contentType: encoded.headers.get('content-type') ?? '',
    body: Buffer.from(await encoded.arrayBuffer()),
  };
}

type Slot = { coords: number[]; value: unknown };
function* indexed(data: unknown, path: string): Generator<Slot> {
  if (!path) return;
  let current: Slot[] = [{ coords: [], value: data }];
  for (const key of path.split('.')) {
    const next: Slot[] = [];
    for (const { coords, value } of current) {
      if (Array.isArray(value)) {
        if (key === '*')
          for (const [index, v] of value.entries()) next.push({ coords: [...coords, index], value: v });
        else if (/^\d+$/.test(key)) next.push({ coords, value: value[Number(key)] });
      } else if (value && typeof value === 'object' && Object.hasOwn(value, key))
        next.push({ coords, value: (value as Record<string, unknown>)[key] });
    }
    current = next;
  }
  for (const { coords, value } of current) {
    if (Array.isArray(value)) {
      for (const [index, v] of value.entries())
        if (v != null) yield { coords: [...coords, index], value: v };
    } else if (value != null) yield { coords, value };
  }
}
export function select(data: unknown, path: string) {
  const iter = indexed(data, path);
  const first = iter.next();
  return first.done || !iter.next().done ? undefined : first.value.value;
}
export function assets(obj: unknown, mapping: Operation['result'], max: number): Asset[] {
  const slots = new Map<string, Asset>();
  for (const key of ['url', 'base64'] as const) {
    for (const { coords, value } of indexed(obj, mapping[key])) {
      if (value === '') continue;
      const position = coords.join('.');
      const slot = slots.get(position) ?? { position };
      if (typeof value === 'string') {
        if (key === 'base64' || value.startsWith('data:')) slot.inline = value;
        else slot.url = value;
      }
      slots.set(position, slot);
      requireThat(slots.size <= max, 'Unexpected media count. Check result mappings before retrying.');
    }
  }
  requireThat(slots.size, 'No media found. Check result mappings and provider history.');
  return Array.from(slots.values()).sort((a, b) =>
    a.position.localeCompare(b.position, 'en', { numeric: true }),
  );
}
export function jobId(obj: unknown, poll: Poll) {
  const id = select(obj, poll.id);
  requireThat(
    (typeof id === 'string' || Number.isSafeInteger(id)) &&
      /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/.test(String(id)),
    'No valid job id. Check poll.id and provider history.',
  );
  return String(id);
}
export function isCancelled(state: string) {
  return /^cancell?ed$/i.test(state);
}
export function stateOf(obj: unknown, poll: Poll) {
  const state = select(obj, poll.state);
  requireThat(
    typeof state === 'string' && state.trim(),
    'Missing or invalid job status. Check poll.state.',
  );
  if (poll.failed.includes(state)) return isCancelled(state) ? 'cancelled' : 'failed';
  return poll.ready.includes(state) ? 'ready' : 'pending';
}
export function endpoint(profile: Target['profile'], path: string, id?: string) {
  return (
    profile.base_url.replace(/\/+$/, '') +
    '/' +
    path.replace(/^\//, '').replace('{id}', encodeURIComponent(id ?? ''))
  );
}
