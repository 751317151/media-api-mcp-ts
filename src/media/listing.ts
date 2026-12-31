import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type Config, type Medium, outputFor } from '../core/config.js';
import { outputFolder } from '../core/workspace.js';
import { assetReference, mediaName } from './identity.js';

export type Entry = { path: string; name: string; kind: Medium };
export const kinds = ['image', 'video', 'audio'] as const;
export type AssetFilter = {
  kind?: Medium;
  query?: string;
  tag?: string;
  date_from?: string;
  date_to?: string;
  offset?: number;
  cursor?: string;
  limit?: number;
};

export function listing(root: string, cfg: Config, { kind, query, tag, date_from, date_to }: AssetFilter) {
  const needle = query?.trim().toLowerCase() ?? '';
  const types = kind ? [kind] : kinds;
  const from = date_from?.replaceAll('-', '');
  const to = date_to?.replaceAll('-', '');
  // 音频类型还取决于它是否与视频共用目录。游标只携带范围摘要，不包含绝对路径。
  const scope = createHash('sha256')
    .update(
      JSON.stringify([root, kind, needle, tag, from, to, cfg.output, cfg.outputs.video, cfg.outputs.audio]),
    )
    .digest('hex');
  async function scan(tags: ReadonlyMap<string, string[]>, signal?: AbortSignal) {
    const folders = new Map<string, Dirent[]>();
    const entries: Entry[] = [];
    const directories = new Set<string>();
    let total = 0;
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
      signal?.throwIfAborted();
      const before = entries.length;
      for (const file of files) {
        const name = file.name;
        if (!file.isFile() || !mediaName(name, type, cfg)) continue;
        total++;
        // 已发布的合法文件名仅包含小写 ASCII 字母、数字与分隔符。
        if (needle && !name.includes(needle)) continue;
        if ((from && name.slice(0, 8) < from) || (to && name.slice(0, 8) > to)) continue;
        const path = join(dir, name);
        if (tag && !tags.get(assetReference(root, path, type).asset_id)?.includes(tag)) continue;
        entries.push({ path, name, kind: type });
      }
      if (entries.length > before) directories.add(dir);
    }
    return { entries, total, directories };
  }
  return { scope, scan };
}

// 使用与排序相同的比较规则，定位第一个严格排在游标之后的条目。
export function pageStart<T>(items: T[], compare: (item: T) => number) {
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
