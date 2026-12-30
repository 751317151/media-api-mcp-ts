import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { acceptsImages, actions, medium } from './core/capabilities.js';
import { type Config, maxInputImages, resolveModel } from './core/config.js';
import { fail, IMAGE_LIMIT, requireThat } from './core/errors.js';
import { localize } from './core/locale.js';
import { inspectImage, readInputs } from './media/files.js';
import type { FileInput } from './providers/adapter.js';
import { inputs } from './tools.js';

// The web form can only submit a particular saved model and never supplies a filesystem path or URL.
const options = z.strictObject({
  profile: z.string().min(1).max(48),
  model: z.string().max(256),
  confirm_upload: z.literal(true),
  request_id: inputs.media_generate_image.shape.request_id,
  capability: z.enum(actions).default('image_to_image'),
  prompt: inputs.media_generate_image.shape.prompt,
  params: inputs.media_generate_image.shape.params,
  size: inputs.media_generate_image.shape.size,
  n: inputs.media_generate_image.shape.n.removeDefault().optional(),
  duration: inputs.media_generate_video.shape.duration,
  fps: inputs.media_generate_video.shape.fps,
  voice: inputs.media_generate_speech.shape.voice,
  speed: inputs.media_generate_speech.shape.speed,
});
export const quoteOptions = options.pick({
  profile: true,
  model: true,
  capability: true,
  n: true,
  duration: true,
});
const testTools = {
  image: 'media_generate_image',
  image_to_image: 'media_generate_image',
  edit: 'media_edit_image',
  video: 'media_generate_video',
  image_video: 'media_generate_video',
  speech: 'media_generate_speech',
  audio: 'media_generate_audio',
  music: 'media_generate_music',
} as const;
const formLimit = IMAGE_LIMIT + 128 * 1024;
async function readForm(req: IncomingMessage) {
  const type = req.headers['content-type'];
  requireThat(type && /^multipart\/form-data;\s*boundary=/i.test(type), '请通过测试表单上传参考图。');
  const length = req.headers['content-length'];
  requireThat(!length || Number(length) <= formLimit, '参考图合计不能超过 24 MiB。');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    requireThat(total <= formLimit, '参考图合计不能超过 24 MiB。');
    chunks.push(chunk);
  }
  try {
    return await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData();
  } catch {
    fail('无法读取图片表单，请重新选择参考图。');
  }
}
export async function testSubmission(
  req: IncomingMessage,
  cfg: Config,
  root: string,
  isAsset: (name: string) => boolean,
  legacy: boolean,
) {
  const form = await readForm(req);
  const raw = form.get('options');
  requireThat(
    typeof raw === 'string' &&
      raw.length <= 65536 &&
      form.getAll('options').length === 1 &&
      Array.from(form.keys()).every((k) => k === 'options' || k === 'image'),
    '测试请求格式无效。',
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('测试请求参数无效。');
  }
  const result = options.safeParse(parsed);
  requireThat(result.success, '请确认测试，并检查模型、输入和测试参数。');
  const { confirm_upload: _, capability, prompt, ...args } = result.data;
  requireThat(!legacy || capability === 'image_to_image', '请使用测试接口。');
  const tool = testTools[capability];
  const input = {
    ...args,
    ...(capability === 'speech' ? { text: prompt } : { prompt }),
    wait: true,
    ...(medium(capability) === 'image' ? { preview: false } : {}),
  };
  const schema =
    tool === 'media_edit_image' ? inputs.media_edit_image.omit({ images: true }) : inputs[tool];
  requireThat(schema.safeParse(input).success, '测试参数与所选能力不匹配。');
  const target = resolveModel(cfg, capability, args);
  requireThat(target.model === args.model, '模型设置已变化，请刷新后重新选择。');
  const references = form.getAll('image');
  const capacity = maxInputImages(target.op, target.action);
  requireThat(
    acceptsImages(capability)
      ? references.length > 0 && references.length <= capacity
      : references.length === 0,
    capacity === 0
      ? localize('当前能力不接收图片。', 'This capability does not accept images.')
      : capacity === 1
        ? localize('当前接口需要 1 张参考图。', 'This profile requires exactly 1 reference image.')
        : localize(`请选择 1 至 ${capacity} 张参考图。`, `Select 1 to ${capacity} reference images.`),
  );
  const files: FileInput[] = [];
  let remaining = IMAGE_LIMIT;
  for (const reference of references) {
    if (typeof reference === 'string') {
      const [revision, name, ...extra] = reference.split('/');
      requireThat(
        revision && /^[a-f0-9]{64}$/.test(revision) && name && !extra.length && isAsset(name),
        '请选择当前项目中的图片素材。',
      );
      const [file] = await readInputs(root, [`${cfg.output}/${name}`], cfg.output);
      requireThat(file && file.data.length <= remaining, '参考图合计不能超过 24 MiB。');
      requireThat(
        createHash('sha256').update(file.data).digest('hex') === revision,
        '项目中的参考图已变化，请移除后重新选择。',
      );
      files.push(file);
      remaining -= file.data.length;
    } else {
      requireThat(
        reference.size > 0 && reference.size <= remaining,
        '请选择非空图片，合计不能超过 24 MiB。',
      );
      const data = Buffer.from(await reference.arrayBuffer());
      const { mime, extension } = await inspectImage(data);
      files.push({ data, mime, extension });
      remaining -= data.length;
    }
  }
  return { tool, args: input, files };
}
