import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type Config, type Medium, outputFor } from '../core/config.js';
import { GALLERY_PAGE_SIZE } from '../core/limits.js';
import { outputFolder } from '../core/workspace.js';
import { readTags } from '../tasks/directory.js';
import { assetReference, mediaName } from './identity.js';

export type GalleryOptions = {
  query?: string;
  kind?: Medium;
  tag?: string;
  sort?: 'newest' | 'largest' | 'name';
  offset?: number;
  limit?: number;
  signal?: AbortSignal;
};

type Entry = { path: string; name: string; kind: Medium };
type FileInfo = Entry & { bytes: number; modified: number };
const kinds = ['image', 'video', 'audio'] as const;

// 保留目录顺序，文件系统返回的先后顺序不影响相同大小或时间的分页。
async function metadata(entries: Entry[], signal?: AbortSignal) {
  let cursor = 0;
  const results: FileInfo[] = [];
  async function worker() {
    while (cursor < entries.length) {
      signal?.throwIfAborted();
      const index = cursor++;
      const entry = entries[index];
      if (!entry) break;
      const stat = await lstat(entry.path).catch(() => null);
      if (stat?.isFile()) results[index] = { ...entry, bytes: stat.size, modified: stat.mtimeMs };
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, entries.length) }, worker));
  signal?.throwIfAborted();
  return results.filter(Boolean);
}

export async function gallery(root: string, cfg: Config, config: string, options: GalleryOptions = {}) {
  const { kind, tag, sort, signal } = options;
  const needle = options.query?.trim().toLowerCase() ?? '';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(500, Math.max(1, options.limit ?? GALLERY_PAGE_SIZE));
  const tags = readTags(config, root);
  const folders = new Map<string, Dirent[]>();
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const type of kind ? [kind] : kinds) {
    signal?.throwIfAborted();
    const dir = await outputFolder(root, outputFor(cfg, type), false);
    let files = folders.get(dir);
    if (!files) {
      files = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      folders.set(dir, files);
    }
    for (const file of files) {
      const name = file.name;
      if (!file.isFile() || !mediaName(name, type)) continue;
      const path = join(dir, name);
      if (seen.has(path)) continue;
      seen.add(path);
      if (needle && !name.toLowerCase().includes(needle)) continue;
      if (tag && !tags.get(assetReference(root, path, type).asset_id)?.includes(tag)) continue;
      entries.push({ path, name, kind: type });
    }
  }
  let page: FileInfo[] = [];
  let missing = 0;
  if (sort === 'name') {
    entries.sort((a, b) => a.name.localeCompare(b.name));
    // 在目录扫描和读取元数据之间消失的文件用后续项补满，不占下一页的偏移量。
    let cursor = offset;
    while (cursor < entries.length && page.length < limit) {
      const batch = entries.slice(cursor, cursor + limit - page.length);
      const files = await metadata(batch, signal);
      page.push(...files);
      cursor += batch.length;
      missing += batch.length - files.length;
    }
  } else {
    const files = await metadata(entries, signal);
    missing = entries.length - files.length;
    files.sort(
      (a, b) =>
        (sort === 'largest' ? b.bytes - a.bytes : b.modified - a.modified) ||
        kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
        a.name.localeCompare(b.name),
    );
    page = files.slice(offset, offset + limit);
  }
  const total = entries.length - missing;
  return {
    items: page.map((item) => {
      const { asset_id } = assetReference(root, item.path, item.kind);
      return { ...item, asset_id, tags: tags.get(asset_id) ?? [] };
    }),
    total,
    all_total: seen.size - missing,
    next_offset: offset + limit < total ? offset + limit : null,
    tags: [...new Set([...tags.values()].flat())].sort(),
  };
}
