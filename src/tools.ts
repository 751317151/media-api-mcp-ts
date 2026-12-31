import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { type Action, actions } from './core/config.js';
import { fail, requireThat } from './core/errors.js';
import type { AssetFilter } from './media/catalog.js';

const project = {
  project_dir: z
    .string()
    .max(4096)
    .optional()
    .describe('Absolute path of the calling project. Required for multiple workspace roots.'),
};
const model = {
  ...project,
  request_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,128}$/)
    .optional()
    .describe(
      'Unique ID per intended generation, e.g. a UUID. Reuse the same ID after interruptions. Local duplicate protection lasts 7 days. Never change IDs to retry automatically.',
    ),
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
  .describe(
    'Authorized project-relative PNG, JPEG or WebP path. Or reuse an authorized image asset_id from the same project.',
  );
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
const generationNames = [
  'media_generate_image',
  'media_edit_image',
  'media_generate_video',
  'media_generate_speech',
  'media_generate_audio',
  'media_generate_music',
] as const;
const tag = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[^\p{Cc}]+$/u);
const page = {
  offset: z.int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.int().min(1).max(100).default(20),
};
const asset = { ...project, asset_id: z.string().min(1).max(256) };
const flow = {
  ...project,
  workflow_id: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  steps: z
    .array(
      z.strictObject({
        tool: z.enum(generationNames),
        arguments: z
          .record(z.string(), z.unknown())
          .describe(
            'Generation arguments without project_dir, wait, preview, request_id, image or images. One output per step.',
          ),
        image_from: z
          .int()
          .min(1)
          .max(9)
          .optional()
          .describe('1-based earlier image step to use as reference.'),
      }),
    )
    .min(1)
    .max(10),
};
export const inputs = {
  media_plan_workflow: z.strictObject(flow),
  media_run_workflow: z.strictObject({
    ...flow,
    plan_id: z.string().regex(/^[a-f0-9]{64}$/),
    recover_only: z
      .boolean()
      .default(false)
      .describe(
        'Only query or download the existing receipt. Stop before any new generation or upload, even if the next step is free.',
      ),
    allow_cross_profile: z.boolean().default(false),
  }),
  media_list_tasks: z.strictObject({
    ...project,
    ...page,
    status: z.enum(['pending', 'in_use', 'download']).optional(),
  }),
  media_set_asset_tags: z.strictObject({ ...asset, tags: z.array(tag).max(16) }),
  media_list_assets: z.strictObject({
    ...project,
    kind: z.enum(['image', 'video', 'audio']).optional(),
    date_from: z.iso.date().optional().describe('First UTC publication date, inclusive (YYYY-MM-DD).'),
    date_to: z.iso.date().optional().describe('Last UTC publication date, inclusive (YYYY-MM-DD).'),
    query: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Case-insensitive published filename substring, e.g. a UTC date YYYYMMDD.'),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Pass next_cursor with the same filters. Takes precedence over offset.'),
    ...page,
    tag: tag.optional(),
  }),
  media_get_asset: z.strictObject({
    ...asset,
    preview: z.boolean().default(false),
  }),
  media_validate_request: z.strictObject({
    tool: z.enum(generationNames),
    arguments: z
      .record(z.string(), z.unknown())
      .describe('Exact generation tool arguments, including project_dir when required.'),
  }),
  media_status: z.strictObject({ ...project, request_id: model.request_id }),
  media_list_models: z.strictObject({
    model: z.string().min(1).max(256).optional(),
    tag: z.string().trim().min(1).max(48).optional().describe('Exact tag from local model_settings.'),
    capability: z.enum(actions).optional(),
    profile: z.string().max(48).optional(),
  }),
  media_generate_image: z.strictObject({
    ...picture,
    image: reference
      .optional()
      .describe('Single project-relative path or image asset_id for image_to_image. Omit images.'),
    images: references
      .optional()
      .describe(
        'One to four project-relative paths or image asset_ids for image_to_image. Omit image. Check max_input_images first.',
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
  media_usage: z.strictObject({}),
};
export type ToolName = keyof typeof inputs;
export type Arguments = AssetFilter & {
  workflow_id?: string;
  plan_id?: string;
  recover_only?: boolean;
  steps?: z.infer<typeof inputs.media_plan_workflow>['steps'];
  allow_cross_profile?: boolean;
  request_id?: string;
  asset_id?: string;
  tool?: (typeof generationNames)[number];
  arguments?: Record<string, unknown>;
  project_dir?: string;
  model?: string;
  profile?: string;
  provider?: string;
  capability?: Action;
  tags?: string[];
  status?: 'pending' | 'in_use' | 'download';
  task_id?: string;
  receipt?: string;
  wait?: boolean;
  preview?: boolean;
} & import('./providers/adapter.js').Generation;
const descriptions: Record<ToolName, string> = {
  media_plan_workflow:
    'Offline plan of 1-10 ordered generation steps. Use image_from for a prior output. Review prices, unknown costs and cross_profile_steps before requesting approval. Repeat with original inputs to check progress, remaining estimates and blocked_step.',
  media_run_workflow:
    'Execute approved steps with the same workflow_id, steps and plan_id. May incur fees. Set recover_only=true to retrieve existing work without new submissions. On paused review next_step before continuing. Only enable allow_cross_profile with explicit permission to send previous outputs. Wait poll_after_seconds before resuming. Never change IDs to bypass an uncertain result.',
  media_list_tasks:
    'List live local receipts only. Filter by pending, in_use or download. Follow resume_with for recovery. Workflow receipts require media_run_workflow. Timestamps are Unix milliseconds. Use media_history for terminal states. No provider calls.',
  media_set_asset_tags:
    'Replace local tags for an existing project asset. Supply up to 16 non-sensitive labels or [] to clear. Does not modify or upload the file.',
  media_list_assets:
    'List generated files in configured project output folders by filename (UTC timestamp descending). Filter by exact tag, kind, inclusive UTC publication dates or case-insensitive filename substring. Prefer next_cursor for subsequent pages. Reuse image asset_id or relative_path only with upload permission.',
  media_get_asset:
    'Inspect a published project asset by asset_id, including verified direct provenance, ordered input references and duration_seconds when available. Set preview=true to receive a small JPEG for images. Offline.',
  media_validate_request:
    'Check one generation tool and its arguments locally, including routing, credentials, reference images and configured cost per submission. No provider request, upload or output. Does not verify provider access.',
  media_status:
    'Check local credentials, supported operations, project paths and pending receipts. Supply the original request_id to check its submission, saved assets and next action without retrying. Offline, no fees.',
  media_list_models:
    'Discover local profiles, model enablement, tags, limits and custom params. Credentials and local settings do not verify remote availability. Only specify optional media settings supported by controls. No provider calls.',
  media_generate_image:
    'Generate still images from a prompt (image). Supply either image or images for image_to_image. Only upload explicitly authorized project images, including metadata. May incur fees. Never auto-repeat a submission.',
  media_edit_image:
    'Edit one to four project-relative PNG/JPEG/WebP files or image asset_ids. Uploads originals including metadata. Obtain explicit permission for these files. May incur fees.',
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
    'Request cancellation only when explicitly authorized and configured. Fees may apply. If pending, wait poll_after_seconds and check the same task or resume its original workflow with recover_only. Do not resubmit.',
  media_history:
    'Read local submission counts, verified output asset IDs and configured cost estimates for this project. Offline. Excludes prompts, provider IDs and secrets.',
  media_usage:
    'Read configured shared budget caps, recorded daily/monthly usage with remaining estimates, per-profile totals and the last 7 UTC days (UTC). Offline, no provider calls or workspace required. Actual charges may differ.',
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
  const readOnlyHint = [
    'media_status',
    'media_list_models',
    'media_history',
    'media_usage',
    'media_list_assets',
    'media_list_tasks',
    'media_plan_workflow',
    'media_get_asset',
    'media_validate_request',
  ].includes(name);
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
      idempotentHint: readOnlyHint || name === 'media_set_asset_tags',
      destructiveHint: name === 'media_cancel_task' || name === 'media_set_asset_tags',
      openWorldHint: !readOnlyHint && name !== 'media_set_asset_tags',
    },
  };
});
export function parseTool(name: string, input: unknown): [ToolName, Arguments] {
  requireThat(Object.hasOwn(inputs, name), 'Unknown media tool.');
  const tool = name as ToolName;
  const parsed = inputs[tool].safeParse(input ?? {});
  if (!parsed.success) {
    // Only publish schema-owned field names. User-defined keys and supplied values may contain secrets.
    const [key, index] = parsed.error.issues[0]?.path ?? [];
    const field =
      typeof key === 'string' && Object.hasOwn(inputs[tool].shape, key)
        ? key + (key === 'images' && typeof index === 'number' ? `[${index}]` : '')
        : undefined;
    fail('Invalid tool arguments. Use tools/list and media_list_models to check allowed fields.', field);
  }
  const args: Arguments = parsed.data;
  requireThat(!args.image || !args.images, 'Pass either image or images, never both.', 'images');
  return [tool, args];
}
