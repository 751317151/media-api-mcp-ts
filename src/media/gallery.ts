import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type Config, type Medium, outputFor } from '../core/config.js';
import { requireThat } from '../core/errors.js';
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
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
};

type Entry = { path: string; name: string; kind: Medium };
type FileInfo = Entry & { bytes: number; modified: number };
const kinds = ['image', 'video', 'audio'] as const;

type Sort = NonNullable<GalleryOptions['sort']>;
type Key = Pick<FileInfo, 'name' | 'kind' | 'bytes' | 'modified'>;

// 游标保存排序键，不依赖锚点文件仍在目录中，也不将传入的名称用于文件访问。
function readCursor(cursor: string, sort: Sort, scope: string, filter?: Medium): Key {
  const [order, kind, name, raw, savedScope, ...extra] = cursor.split(':');
  const rank = Number(raw);
  requireThat(
    order === sort &&
      savedScope === scope &&
      (kind === 'image' || kind === 'video' || kind === 'audio') &&
      (!filter || filter === kind) &&
      name &&
      mediaName(name, kind) &&
      !extra.length &&
      Number.isFinite(rank) &&
      String(rank) === raw &&
      (sort === 'newest' || (sort === 'name' ? rank === 0 : Number.isInteger(rank) && rank >= 0)),
    '素材筛选参数无效。',
  );
  return { name, kind, bytes: rank, modified: rank };
}

// 使用与排序相同的比较规则，定位第一个严格排在游标之后的条目。
function pageStart<T>(items: T[], compare: (item: T) => number) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const item = items[middle];
    if (item !== undefined && compare(item) <= 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function compareName(a: Pick<Entry, 'kind' | 'name'>, b: Pick<Entry, 'kind' | 'name'>) {
  return a.name.localeCompare(b.name) || kinds.indexOf(a.kind) - kinds.indexOf(b.kind);
}

function compareFiles(a: Key, b: Key, sort: Sort) {
  return (
    (sort === 'largest' ? b.bytes - a.bytes : b.modified - a.modified) ||
    kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
    a.name.localeCompare(b.name)
  );
}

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
  const { kind, tag, sort = 'newest', signal } = options;
  const needle = options.query?.trim().toLowerCase() ?? '';
  const types = kind ? [kind] : kinds;
  // 翻页可以调整页长，但切换筛选或输出目录后必须从第一页开始。
  const scope = createHash('sha256')
    .update(JSON.stringify([root, kind, needle, tag, types.map((type) => outputFor(cfg, type))]))
    .digest('hex');
  const after = options.cursor === undefined ? undefined : readCursor(options.cursor, sort, scope, kind);
  let offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(500, Math.max(1, options.limit ?? GALLERY_PAGE_SIZE));
  const tags = readTags(config, root);
  const folders = new Map<string, Dirent[]>();
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const type of types) {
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
    entries.sort(compareName);
    if (after) offset = pageStart(entries, (entry) => compareName(entry, after));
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
    files.sort((a, b) => compareFiles(a, b, sort));
    if (after) offset = pageStart(files, (file) => compareFiles(file, after, sort));
    page = files.slice(offset, offset + limit);
  }
  const total = entries.length - missing;
  const last = offset + page.length < total ? page.at(-1) : undefined;
  return {
    items: page.map((item) => {
      const { asset_id } = assetReference(root, item.path, item.kind);
      return { ...item, asset_id, tags: tags.get(asset_id) ?? [] };
    }),
    total,
    all_total: seen.size - missing,
    next_offset: last ? offset + page.length : null,
    next_cursor: last
      ? [
          sort,
          last.kind,
          last.name,
          sort === 'name' ? 0 : sort === 'largest' ? last.bytes : last.modified,
          scope,
        ].join(':')
      : null,
    tags: [...new Set([...tags.values()].flat())].sort(),
  };
}
