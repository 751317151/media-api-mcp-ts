import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { type Config, outputFor } from '../core/config.js';
import { fail, requireThat } from '../core/errors.js';
import { outputFolder } from '../core/workspace.js';
import { readTags } from '../tasks/directory.js';
import { inspectFile } from './files.js';
import { assetReference, mediaName, versionOf } from './identity.js';
import { type AssetFilter, type Entry, listing, pageStart } from './listing.js';

export type { AssetFilter } from './listing.js';
export { assetReference, mediaName };

const unavailable = 'No matching published asset in this project. Check media_list_assets.';
function resolveAsset(root: string, cfg: Config, id: string) {
  const [prefix, kind, , name] = id.split(':');
  requireThat(
    prefix === 'asset' &&
      (kind === 'image' || kind === 'video' || kind === 'audio') &&
      name &&
      mediaName(name, kind, cfg),
    unavailable,
  );
  const path = join(root, outputFor(cfg, kind), name);
  const ref = assetReference(root, path, kind);
  requireThat(ref.asset_id === id, unavailable);
  return { ...ref, kind, path, name } as const;
}

export function imageReference(root: string, cfg: Config, value: string) {
  if (!value.startsWith('asset:')) return value;
  const asset = resolveAsset(root, cfg, value);
  requireThat(asset.kind === 'image', 'Only image assets can be used as references.');
  return asset.relative_path;
}

function comparePublished(a: Entry, b: Entry) {
  return b.name.localeCompare(a.name) || b.path.localeCompare(a.path);
}

export async function listAssets(
  root: string,
  cfg: Config,
  filter: AssetFilter,
  labels = new Map<string, string[]>(),
  signal?: AbortSignal,
) {
  const { date_from, date_to, kind, cursor, limit = 20 } = filter;
  requireThat(
    !date_from || !date_to || date_from <= date_to,
    'date_to must be on or after date_from.',
    'date_to',
  );
  const { scope, scan } = listing(root, cfg, filter);
  let after: Entry | undefined;
  if (cursor !== undefined) {
    const [order, type, name, savedScope, ...extra] = cursor.split(':');
    requireThat(
      order === 'published' &&
        (type === 'image' || type === 'video' || type === 'audio') &&
        (!kind || kind === type) &&
        name &&
        mediaName(name, type, cfg) &&
        savedScope === scope &&
        !extra.length,
      'Invalid asset cursor. Start again with the same project and filters.',
      'cursor',
    );
    // 只用于比较同名文件，不从游标读取文件，也不要求上一页的最后一项仍存在。
    after = { name, kind: type, path: join(root, outputFor(cfg, type), name) };
  }
  const { entries } = await scan(labels, signal);
  const ordered = entries.sort(comparePublished);
  const offset = after ? pageStart(ordered, (item) => comparePublished(item, after)) : (filter.offset ?? 0);
  const page = ordered.slice(offset, offset + limit);
  const items = page.map(({ path, ...item }) => {
    const ref = assetReference(root, path, item.kind);
    return { ...item, ...ref, tags: labels.get(ref.asset_id) ?? [] };
  });
  const last = offset + page.length < ordered.length ? page.at(-1) : undefined;
  return {
    items,
    total: ordered.length,
    next_offset: last ? offset + page.length : null,
    next_cursor: last ? ['published', last.kind, last.name, scope].join(':') : null,
  };
}

export async function listProjectAssets(
  root: string,
  cfg: Config,
  config: string,
  filter: AssetFilter,
  signal?: AbortSignal,
) {
  // 标签筛选影响总数和游标，必须在分页前完成。其他查询只为当前页补齐标签。
  if (filter.tag) return listAssets(root, cfg, filter, readTags(config, root, undefined, cfg), signal);
  const page = await listAssets(root, cfg, filter, undefined, signal);
  const tags = readTags(
    config,
    root,
    page.items.map((item) => item.asset_id),
    cfg,
  );
  for (const item of page.items) item.tags = tags.get(item.asset_id) ?? [];
  return page;
}

export async function locateAsset(root: string, cfg: Config, id: string) {
  const asset = resolveAsset(root, cfg, id);
  await outputFolder(root, outputFor(cfg, asset.kind), false);
  const stat = await lstat(asset.path).catch(() => fail(unavailable));
  requireThat(stat.isFile(), unavailable);
  return { ...asset, version: versionOf(stat), bytes: stat.size, modified: stat.mtimeMs };
}

export async function getAsset(root: string, cfg: Config, id: string, preview: boolean) {
  const { path, version: _, ...asset } = await locateAsset(root, cfg, id);
  const info = await inspectFile(path, asset.kind, preview);
  return { ...asset, ...info };
}
