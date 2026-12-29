import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { type Config, type Medium, outputFor } from '../core/config.js';
import { fail, requireThat } from '../core/errors.js';
import { outputFolder } from '../core/workspace.js';
import { inspectFile } from './files.js';

export function mediaName(name: string, kind: Medium) {
  if (!/^\d{14}-[\da-f]{8}-[\da-f]{3}-\d+\.[a-z0-9]+$/.test(name)) return false;
  return {
    image: /\.(png|jpg|webp)$/,
    video: /\.(mp4|mov|webm)$/,
    audio: /\.(mp3|ogg|aac|flac|wav|m4a|webm|weba)$/,
  }[kind].test(name);
}

// IDs identify a published path within one resolved workspace. They never confer read permission.
export function assetReference(root: string, path: string, kind: Medium) {
  const relative_path = relative(root, path).split(sep).join('/');
  const scope = process.platform === 'win32' ? root.toLowerCase() : root;
  const digest = createHash('sha256')
    .update(JSON.stringify([scope, kind, relative_path]))
    .digest('hex')
    .slice(0, 32);
  return { relative_path, asset_id: `asset:${kind}:${digest}:${basename(path)}` };
}

const unavailable = 'No matching published asset in this project. Check media_list_assets.';
function resolveAsset(root: string, cfg: Config, id: string) {
  const [prefix, kind, , name] = id.split(':');
  requireThat(
    prefix === 'asset' &&
      (kind === 'image' || kind === 'video' || kind === 'audio') &&
      name &&
      mediaName(name, kind),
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

export interface AssetFilter {
  kind?: Medium;
  query?: string;
  tag?: string;
  date_from?: string;
  date_to?: string;
  offset?: number;
  limit?: number;
}

export async function listAssets(
  root: string,
  cfg: Config,
  { kind, query, tag, date_from, date_to, offset = 0, limit = 20 }: AssetFilter,
  labels = new Map<string, string[]>(),
) {
  const from = date_from?.replaceAll('-', '');
  const to = date_to?.replaceAll('-', '');
  requireThat(!from || !to || from <= to, 'date_to must be on or after date_from.', 'date_to');
  const found = new Map<string, { kind: Medium; name: string; path: string }>();
  for (const type of ['image', 'video', 'audio'] as const) {
    if (kind && type !== kind) continue;
    const dir = await outputFolder(root, outputFor(cfg, type), false);
    const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    for (const entry of entries) {
      const name = entry.name;
      if (!entry.isFile() || !mediaName(name, type) || (query && !name.includes(query))) continue;
      const day = name.slice(0, 8);
      if ((from && day < from) || (to && day > to)) continue;
      const path = join(dir, name);
      if (!found.has(path)) found.set(path, { kind: type, name, path });
    }
  }
  const ordered = [...found.values()]
    .filter(
      (item) => !tag || labels.get(assetReference(root, item.path, item.kind).asset_id)?.includes(tag),
    )
    .sort((a, b) => b.name.localeCompare(a.name) || b.path.localeCompare(a.path));
  const items = ordered.slice(offset, offset + limit).map(({ path, ...item }) => {
    const ref = assetReference(root, path, item.kind);
    return { ...item, ...ref, tags: labels.get(ref.asset_id) ?? [] };
  });
  return {
    items,
    total: ordered.length,
    next_offset: offset + limit < ordered.length ? offset + limit : null,
  };
}

export async function getAsset(root: string, cfg: Config, id: string, preview: boolean) {
  const { path, ...asset } = resolveAsset(root, cfg, id);
  await outputFolder(root, outputFor(cfg, asset.kind), false);
  const stat = await lstat(path).catch(() => fail(unavailable));
  requireThat(stat.isFile(), unavailable);
  const info = await inspectFile(path, asset.kind, preview);
  return { ...asset, bytes: stat.size, modified: stat.mtimeMs, ...info };
}
