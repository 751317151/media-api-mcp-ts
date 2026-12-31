import { watch } from 'node:fs';
import { lstat } from 'node:fs/promises';
import type { Config, Medium } from '../core/config.js';
import { requireThat } from '../core/errors.js';
import { GALLERY_PAGE_SIZE } from '../core/limits.js';
import { readTags } from '../tasks/directory.js';
import { assetReference, mediaName } from './identity.js';
import { type Entry, kinds, listing, pageStart } from './listing.js';

export type GalleryOptions = {
  query?: string;
  kind?: Medium;
  tag?: string;
  sort?: 'newest' | 'largest' | 'name';
  offset?: number;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
  index?: GalleryIndex;
};

type FileInfo = Entry & { bytes: number; modified: number };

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

// 每个控制台只保留一份短期排序结果。目录监听仅负责让缓存提前失效，
// 每次翻页仍检查目录、所有匹配文件名和当前页的元数据，不缓存标签或文件内容。
export class GalleryIndex {
  private current?: { key: string; entries: Entry[]; files: FileInfo[] };
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;

  clear() {
    this.current = undefined;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
  }

  async lookup(key: string, entries: Entry[], after: Key, sort: Sort, limit: number, signal?: AbortSignal) {
    const cached = this.current;
    if (
      !cached ||
      cached.key !== key ||
      entries.length !== cached.entries.length ||
      !entries.every((item, i) => item.path === cached.entries[i]?.path)
    )
      return;
    const offset = pageStart(cached.files, (file) => compareFiles(file, after, sort));
    const batch = cached.files.slice(offset, offset + limit);
    const page = await metadata(batch, signal);
    if (
      this.current === cached &&
      page.length === batch.length &&
      page.every((file, i) => file.bytes === batch[i]?.bytes && file.modified === batch[i]?.modified)
    )
      return { offset, page };
  }

  // 先监听再读取，扫描时发生变更或切换查询时，旧请求不能写回索引。
  begin(key: string, entries: Entry[], directories: Set<string>, limit: number) {
    this.clear();
    if (entries.length <= limit || entries.length > 50000) return;
    const controller = new AbortController();
    this.controller = controller;
    const invalidate = () => {
      if (this.controller === controller) this.clear();
    };
    try {
      for (const dir of directories)
        watch(dir, { persistent: false, signal: controller.signal }, invalidate).once('error', invalidate);
    } catch {
      invalidate();
      return;
    }
    this.timer = setTimeout(invalidate, 30000).unref();
    return (files?: FileInfo[]) => {
      if (controller.signal.aborted) return;
      if (!files || files.length !== entries.length) {
        invalidate();
        return;
      }
      this.current = { key, entries, files };
    };
  }
}

export async function gallery(root: string, cfg: Config, config: string, options: GalleryOptions = {}) {
  const { kind, sort = 'newest', signal } = options;
  const { scope, scan } = listing(root, cfg, options);
  const after = options.cursor === undefined ? undefined : readCursor(options.cursor, sort, scope, kind);
  let offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(500, Math.max(1, options.limit ?? GALLERY_PAGE_SIZE));
  const tags = readTags(config, root, undefined, cfg);
  const { entries, total: all, directories } = await scan(tags, signal);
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
    const key = `${sort}:${scope}`;
    const cached = after && (await options.index?.lookup(key, entries, after, sort, limit, signal));
    if (cached) {
      ({ offset, page } = cached);
    } else {
      const publish = options.index?.begin(key, entries, directories, limit);
      const files = await metadata(entries, signal).catch((error) => {
        publish?.();
        throw error;
      });
      missing = entries.length - files.length;
      files.sort((a, b) => compareFiles(a, b, sort));
      publish?.(files);
      if (after) offset = pageStart(files, (file) => compareFiles(file, after, sort));
      page = files.slice(offset, offset + limit);
    }
  }
  const total = entries.length - missing;
  const last = offset + page.length < total ? page.at(-1) : undefined;
  return {
    items: page.map((item) => {
      const { asset_id } = assetReference(root, item.path, item.kind);
      return { ...item, asset_id, tags: tags.get(asset_id) ?? [] };
    }),
    total,
    all_total: all - missing,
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
