import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { type Action, actions } from './core/config.js';
import { requireThat } from './core/errors.js';

const project = {
  project_dir: z
    .string()
    .max(4096)
    .optional()
    .describe('Absolute path of the calling project. Required for multiple workspace roots.'),
};
const model = {
  ...project,
  profile: z.string().max(48).optional(),
  provider: z.string().max(48).optional().describe('Alias for profile.'),
  model: z.string().max(256).optional(),
  params: z
    .record(z.string().max(48), z.union([z.string().max(2048), z.number(), z.boolean()]))
    .optional()
    .describe('Only parameters returned by media_list_models.'),
  wait: z
    .boolean()
    .optional()
    .describe(
      'For queued APIs, wait for completion. Defaults to true for images and false for audio/video.',
    ),
};
const prompt = z.string().min(1).max(12000);
const reference = z
  .string()
  .min(1)
  .max(4096)
  .describe('Authorized project-relative PNG, JPEG or WebP path.');
const references = z.array(reference).min(1).max(4);
const preview = z.boolean().default(true);
const picture = {
  ...model,
  prompt,
  size: z.string().max(20).optional(),
  n: z.int().min(1).max(4).default(1),
  preview,
};
const task = { ...project, task_id: z.string().regex(/^[a-f0-9]{32}$/) };
const duration = z.number().positive().max(3600).optional();
const effects = { ...model, prompt, duration };
const recovery = { preview, wait: z.boolean().optional() };
export const inputs = {
  media_status: z.strictObject(project),
  media_list_models: z.strictObject({
    capability: z.enum(actions).optional(),
    profile: z.string().max(48).optional(),
  }),
  media_generate_image: z.strictObject({
    ...picture,
    image: reference
      .optional()
      .describe('Single project-relative reference for image_to_image. Omit images.'),
    images: references
      .optional()
      .describe(
        'One to four project-relative references for image_to_image. Omit image. Check max_input_images first.',
      ),
  }),
  media_edit_image: z.strictObject({
    ...picture,
    images: references,
  }),
  media_generate_video: z.strictObject({
    ...model,
    prompt,
    duration,
    image: reference.optional(),
    size: z.string().max(20).optional(),
    fps: z.int().min(1).max(120).optional(),
  }),
  media_generate_speech: z.strictObject({
    ...model,
    text: prompt,
    voice: z.string().min(1).max(512).optional(),
    speed: z.number().min(0.25).max(4).optional(),
  }),
  media_generate_audio: z.strictObject(effects),
  media_generate_music: z.strictObject(effects),
  media_recover: z.strictObject({ ...project, receipt: task.task_id, ...recovery }),
  media_get_task: z.strictObject({ ...task, ...recovery }),
  media_cancel_task: z.strictObject(task),
  media_history: z.strictObject({ ...project, limit: z.int().min(1).max(100).default(20) }),
};
export type ToolName = keyof typeof inputs;
export type Arguments = {
  project_dir?: string;
  model?: string;
  profile?: string;
  provider?: string;
  limit?: number;
  capability?: Action;
  task_id?: string;
  receipt?: string;
  wait?: boolean;
  preview?: boolean;
} & import('./providers/adapter.js').Generation;
const descriptions: Record<ToolName, string> = {
  media_status:
    'Check local credentials, supported operations, project paths and pending receipts. Offline, no fees.',
  media_list_models:
    'Discover local profiles, models, constraints, adjustable controls and custom params. Only specify optional media settings supported by controls. No provider calls.',
  media_generate_image:
    'Generate still images from a prompt (image). Supply either image or images for image_to_image. Only upload explicitly authorized project images, including metadata. May incur fees. Never auto-repeat a submission.',
  media_edit_image:
    'Edit one to four project-relative PNG/JPEG/WebP files. Uploads originals including metadata. Obtain explicit permission for these files. May incur fees.',
  media_generate_video:
    'Generate video from a prompt. Optional image uploads one authorized project image including metadata. May incur fees. Query returned task_id via media_get_task.',
  media_generate_speech: 'Synthesize speech from text using a configured voice. May incur fees.',
  media_generate_audio: 'Generate original audio or sound effects from a prompt. May incur fees.',
  media_generate_music: 'Generate original music from an authorized description. May incur fees.',
  media_recover:
    'Resume an existing poll or download receipt in the same project. GET only. Waits for completion by default.',
  media_get_task:
    'Query a local task_id once. Downloads completed results into the same project. No repeat generation. Wait at least poll_after_seconds before querying again.',
  media_cancel_task:
    'Request cancellation of an existing job only when explicitly authorized and configured. May not refund fees.',
  media_history:
    'Read local submission counts and configured cost estimates for this project. Offline. Excludes prompts, provider IDs and secrets.',
};
export const generationTools: Partial<Record<ToolName, Action>> = {
  media_generate_image: 'image',
  media_edit_image: 'edit',
  media_generate_video: 'video',
  media_generate_speech: 'speech',
  media_generate_audio: 'audio',
  media_generate_music: 'music',
};
export const toolList: Tool[] = (Object.keys(inputs) as ToolName[]).map((name) => {
  const readOnlyHint = ['media_status', 'media_list_models', 'media_history'].includes(name);
  const inputSchema = z.toJSONSchema(inputs[name], {
    io: 'input',
    target: 'draft-7',
  }) as Tool['inputSchema'];
  return {
    name,
    description: descriptions[name],
    inputSchema,
    annotations: {
      readOnlyHint,
      idempotentHint: readOnlyHint,
      destructiveHint: name === 'media_cancel_task',
      openWorldHint: !readOnlyHint,
    },
  };
});
export function parseTool(name: string, input: unknown): [ToolName, Arguments] {
  requireThat(Object.hasOwn(inputs, name), 'Unknown media tool.');
  const tool = name as ToolName;
  const parsed = inputs[tool].safeParse(input ?? {});
  requireThat(
    parsed.success,
    'Invalid tool arguments. Use tools/list and media_list_models to check allowed fields.',
  );
  const args: Arguments = parsed.data;
  requireThat(!args.image || !args.images, 'Pass either image or images, never both.');
  return [tool, args];
}
