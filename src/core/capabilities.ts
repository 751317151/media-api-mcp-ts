import { requireThat } from './errors.js';

/** Shared by the MCP gateway and the browser. Keep this module free of Node dependencies. */
export const actions = [
  'image',
  'image_to_image',
  'edit',
  'video',
  'image_video',
  'speech',
  'audio',
  'music',
] as const;
export type Action = (typeof actions)[number];
export type Medium = 'image' | 'video' | 'audio';
export function medium(action: Action): Medium {
  if (action === 'image' || action === 'image_to_image' || action === 'edit') return 'image';
  return action === 'video' || action === 'image_video' ? 'video' : 'audio';
}
export function acceptsImages(action: Action) {
  return action === 'image_to_image' || action === 'edit' || action === 'image_video';
}

export function validSize(value: string) {
  return (
    /^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(value) &&
    value.split('x').every((side) => Number(side) >= 64 && Number(side) <= 4096)
  );
}

// Both expansions are explicit so an existing single-image template stays single-image.
export const inlineImages = '{{images:inline_data}}';
export const numberedImages = '{{images:numbered}}';
export const arrayImageVariables = ['images', 'data_uris', 'images:inline_data', 'images:numbered'];

export const imageEncodings = ['base64', 'data_uri', 'base64_array', 'data_uri_array'] as const;
export type ImageEncoding = (typeof imageEncodings)[number];
export function isImageArray(encoding: ImageEncoding) {
  return encoding === 'base64_array' || encoding === 'data_uri_array';
}
export function imageField(field: string | undefined, encoding: ImageEncoding | undefined, count: number) {
  if (field && field !== 'auto') return field;
  if (encoding) return isImageArray(encoding) ? 'images' : 'image';
  return count === 1 ? 'image' : 'image[]';
}
export const imageFieldPattern = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}(\[\])?$/;
export function validImageField(field: string) {
  return (
    imageFieldPattern.test(field) &&
    !/^(?:model|prompt|size|width|height|n|response_format|duration|fps|text|api_?key|access_?token|authorization|password|__proto__|prototype|constructor)$/i.test(
      field,
    )
  );
}

export function namesIn(body: unknown) {
  const names = new Set<string>();
  function visit(v: unknown, depth = 0, parent?: object, field = '') {
    requireThat(depth < 50, 'Invalid template nesting.');
    if (typeof v === 'string') {
      if (v.includes(inlineImages))
        requireThat(
          v === inlineImages && Array.isArray(parent),
          'Use inline image parts as an array item.',
        );
      if (v.includes(numberedImages))
        requireThat(
          v === numberedImages &&
            parent &&
            !Array.isArray(parent) &&
            validImageField(field) &&
            !field.endsWith('[]') &&
            [2, 3, 4].every((i) => !Object.hasOwn(parent, `${field}_${i}`)),
          'Use numbered images as a separate field without conflicting numbered keys.',
        );
      for (const m of v.matchAll(/\{\{(.*?)\}\}/g)) names.add(m[1] ?? '');
    }
    if (v && typeof v === 'object')
      for (const [key, item] of Object.entries(v)) {
        requireThat(
          !/^(api[_-]?key|access[_-]?token|authorization|password|__proto__|prototype|constructor)$/i.test(
            key,
          ),
          'Invalid template. Use local credentials for secrets.',
        );
        visit(item, depth + 1, v, key);
      }
  }
  visit(body);
  return names;
}
interface ImageInput {
  transport?: 'multipart' | 'json';
  image_encoding?: ImageEncoding;
  body?: unknown;
  max_input_images?: number;
}
export function inputCapacity(op: ImageInput, action: Action) {
  if (!acceptsImages(action)) return 0;
  if (action === 'image_video') return 1;
  if (op.transport === 'multipart') return 4;
  if (op.image_encoding) return isImageArray(op.image_encoding) ? 4 : 1;
  const names = namesIn(op.body);
  return arrayImageVariables.some((key) => names.has(key)) ? 4 : 1;
}
/** Input count is independent of the number of generated images. */
export function maxInputImages(op: ImageInput, action: Action) {
  return op.max_input_images ?? inputCapacity(op, action);
}
