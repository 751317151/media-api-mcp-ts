import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gallery } from '../src/console-state.js';
import { outputFor, parseConfig, starter } from '../src/core/config.js';
import { Gateway } from '../src/gateway.js';
import { assetReference } from '../src/media/catalog.js';
import { GalleryIndex } from '../src/media/gallery.js';
import { readTags, setTags } from '../src/tasks/directory.js';
import { makePng, sandbox } from './support.js';

type DirectoryWatch = { signal: AbortSignal; change: () => void; error?: () => void };
const scan = vi.hoisted(() => ({
  count: 0,
  active: 0,
  peak: 0,
  before: undefined as ((file: string) => Promise<void>) | undefined,
  watches: undefined as DirectoryWatch[] | undefined,
}));
// 控制通知时机，避免建测试目录时的延迟事件干扰稳定命中测试。其余用例使用真实监听。
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    watch(dir: string, options: { signal: AbortSignal }, change: () => void) {
      if (!scan.watches) return fs.watch(dir, options, change);
      const watch: DirectoryWatch = { signal: options.signal, change };
      scan.watches.push(watch);
      return {
        once(event: 'error', handler: () => void) {
          watch[event] = handler;
        },
      };
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async lstat(file: string) {
      if (!file.endsWith('.png')) return fs.lstat(file);
      scan.count++;
      scan.peak = Math.max(scan.peak, ++scan.active);
      try {
        await scan.before?.(file);
        return await fs.lstat(file);
      } finally {
        scan.active--;
      }
    },
  };
});
const filename = (index: number) => `20261230120000-${index.toString(16).padStart(8, '0')}-abc-1.png`;
async function fixture() {
  const { root, config } = await sandbox();
  const cfg = parseConfig(starter('https://example.org/v1', 'mock', 'studio', 'none'));
  const dir = join(root, outputFor(cfg, 'image'));
  await mkdir(dir, { recursive: true });
  const stamp = new Date('2026-12-01T00:00:00.000Z');
  await Promise.all(
    Array.from({ length: 24 }, async (_, i) => {
      const path = join(dir, filename(23 - i));
      await writeFile(path, 'same size');
      await utimes(path, stamp, stamp);
    }),
  );
  await mkdir(join(dir, filename(25)));
  return { root, config, dir, cfg };
}
beforeEach(() => {
  Object.assign(scan, { count: 0, active: 0, peak: 0, before: undefined, watches: undefined });
});

describe('gallery directory scans', () => {
  it.each([1, 4])(
    'bounds full tag validation and stops before writing on abort with max_concurrency=%i',
    async (max_concurrency) => {
      const { config, root, dir } = await fixture();
      await writeFile(
        config,
        JSON.stringify({ ...starter('https://example.org/v1', 'mock', 'studio', 'none'), max_concurrency }),
      );
      const png = await makePng();
      const paths = Array.from({ length: 6 }, (_, index) => join(dir, filename(index)));
      await Promise.all(paths.map((path) => writeFile(path, png)));
      const ids = paths.map((path) => assetReference(root, path, 'image').asset_id);
      const gateway = new Gateway();
      const ctx = { config, roots: [pathToFileURL(root).href] };
      const width = Math.min(max_concurrency, 2);
      const bothStarted = Promise.withResolvers<void>();
      scan.before = async () => {
        if (scan.active === width) bothStarted.resolve();
        await bothStarted.promise;
      };
      const results = await gateway.tagAssets(ids, ['before'], ctx);
      expect(results.map((row) => row.asset_id)).toEqual(ids);
      expect(scan.peak).toBe(width);
      expect(scan.count).toBe(6);
      const controller = new AbortController();
      scan.before = async () => controller.abort();
      scan.count = 0;
      await expect(
        gateway.tagAssets(ids, ['after'], { ...ctx, signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(scan.active).toBe(0);
      expect(scan.count).toBeLessThanOrEqual(width);
      expect([...readTags(config, root).values()]).toEqual(ids.map(() => ['before']));
    },
  );
  it('checks only matches and only the requested page when sorting by name', async () => {
    const { root, config, cfg, dir } = await fixture();
    const id = assetReference(root, join(dir, filename(12)), 'image').asset_id;
    setTags(config, root, id, ['keep']);
    expect(await gallery(root, cfg, config, { query: 'missing' })).toMatchObject({
      items: [],
      total: 0,
      all_total: 24,
    });
    expect(scan.count).toBe(0);
    expect(await gallery(root, cfg, config, { tag: 'keep', query: 'ABC', kind: 'image' })).toMatchObject({
      items: [{ asset_id: id, tags: ['keep'] }],
      total: 1,
      all_total: 24,
    });
    expect(scan.count).toBe(1);
    const page = await gallery(root, cfg, config, { sort: 'name', offset: 11, limit: 3 });
    expect(page.items.map((item) => item.name)).toEqual([11, 12, 13].map(filename));
    expect(scan.count).toBe(4);
    expect(page).toMatchObject({ next_offset: 14, total: 24, all_total: 24 });
    const empty = await gallery(root, cfg, config, { sort: 'name', offset: 50 });
    expect(empty).toMatchObject({ items: [], total: 24, next_offset: null });
    expect(scan.count).toBe(4);
  });
  it.each(['largest', 'newest'] as const)(
    'bounds metadata reads and keeps equal %s results ordered',
    async (sort) => {
      const { root, config, cfg } = await fixture();
      const page = await gallery(root, cfg, config, { sort, offset: 6, limit: 5 });
      expect(page.items.map((item) => item.name)).toEqual([6, 7, 8, 9, 10].map(filename));
      expect(scan.count).toBe(24);
      expect(scan.peak).toBeGreaterThan(1);
      expect(scan.peak).toBeLessThanOrEqual(8);
    },
  );
  it.each(['name', 'largest'] as const)(
    'fills holes when files disappear or become directories during a %s scan',
    async (sort) => {
      const { root, config, cfg } = await fixture();
      scan.before = async (file) => {
        if (file.endsWith(filename(1))) await rm(file);
        if (file.endsWith(filename(2))) {
          await rm(file);
          await mkdir(file);
        }
      };
      const page = await gallery(root, cfg, config, { sort, limit: 3 });
      expect(page.items.map((item) => item.name)).toEqual([0, 3, 4].map(filename));
      expect(page).toMatchObject({ total: 22, all_total: 22, next_offset: 3 });
      scan.before = undefined;
      const more = await gallery(root, cfg, config, { sort, offset: 3, limit: 2 });
      expect(more.items.map((item) => item.name)).toEqual([5, 6].map(filename));
    },
  );
  it.each(['name', 'newest', 'largest'] as const)(
    'continues %s after deletions, including the cursor itself, and an insertion before the page',
    async (sort) => {
      const { root, config, cfg, dir } = await fixture();
      const options = { sort, query: 'ABC', kind: 'image', limit: 4 } as const;
      const first = await gallery(root, cfg, config, options);
      expect(first.items.map((item) => item.name)).toEqual([0, 1, 2, 3].map(filename));
      for (const index of [0, 3]) await rm(join(dir, filename(index)));
      const second = await gallery(root, cfg, config, {
        ...options,
        offset: 4,
        cursor: first.next_cursor ?? '',
      });
      expect(second.items.map((item) => item.name)).toEqual([4, 5, 6, 7].map(filename));
      expect(second).toMatchObject({ total: 22, next_offset: 6 });
      await writeFile(join(dir, filename(0)), 'larger and newer');
      const third = await gallery(root, cfg, config, {
        ...options,
        offset: 6,
        cursor: second.next_cursor ?? '',
      });
      expect(third.items.map((item) => item.name)).toEqual([8, 9, 10, 11].map(filename));
      expect(third).toMatchObject({ total: 23, next_offset: 11 });
      if (sort === 'name') expect(scan.count).toBe(12);
      const tail = await gallery(root, cfg, config, {
        ...options,
        limit: 20,
        cursor: third.next_cursor ?? '',
      });
      expect(tail.items.map((item) => item.name)).toEqual(
        Array.from({ length: 12 }, (_, i) => filename(i + 12)),
      );
      expect(tail).toMatchObject({ next_offset: null, next_cursor: null });
    },
  );
  it('binds a cursor to the filters and output directories, independent of page size', async () => {
    const { root, cfg, config, dir } = await fixture();
    for (const index of [0, 1, 2]) {
      const id = assetReference(root, join(dir, filename(index)), 'image').asset_id;
      setTags(config, root, id, ['选片:一']);
    }
    const filter = { query: ' ABC ', tag: '选片:一', kind: 'image', sort: 'name' } as const;
    const first = await gallery(root, cfg, config, { ...filter, limit: 1 });
    const next = { ...filter, cursor: first.next_cursor ?? '', query: 'abc', limit: 2 };
    expect((await gallery(root, cfg, config, next)).items.map((i) => i.name)).toEqual([1, 2].map(filename));
    for (const change of [{ kind: undefined }, { tag: '选片:二' }, { query: '0000' }]) {
      await expect(gallery(root, cfg, config, { ...next, ...change })).rejects.toThrow('素材筛选参数无效');
    }
    await expect(gallery(root, { ...cfg, output: 'moved' }, config, next)).rejects.toThrow(
      '素材筛选参数无效',
    );
    expect(scan.count).toBe(3);
  });
  it.each(['newest', 'largest'] as const)(
    'reuses only stable %s ordering, rereads the visible page and rebuilds on changes',
    async (sort) => {
      const { root, config, cfg, dir } = await fixture();
      const index = new GalleryIndex();
      const options = { sort, limit: 4, index };
      scan.watches = [];
      try {
        const first = await gallery(root, cfg, config, options);
        const cursor = first.next_cursor ?? '';
        expect(scan.count).toBe(24);
        expect(scan.watches).toHaveLength(1);
        const id = assetReference(root, join(dir, filename(4)), 'image').asset_id;
        setTags(config, root, id, ['new']);
        const second = await gallery(root, cfg, config, { ...options, cursor });
        expect(second.items[0]).toMatchObject({ name: filename(4), tags: ['new'] });
        expect(scan.count).toBe(28);
        await writeFile(join(dir, filename(4)), 'larger than before');
        const updated = await gallery(root, cfg, config, { ...options, cursor });
        expect(updated.items.map((x) => x.name)).toEqual([5, 6, 7, 8].map(filename));
        expect(scan.count).toBe(28 + 4 + 24);
        await rm(join(dir, filename(5)));
        await writeFile(join(dir, filename(26)), 'larger and newer');
        expect((await gallery(root, cfg, config, { ...options, cursor })).items.map((x) => x.name)).toEqual(
          [6, 7, 8, 9].map(filename),
        );
        scan.count = 0;
        await gallery(root, cfg, config, options);
        expect(scan.count).toBe(24);
        index.clear();
        await gallery(root, cfg, config, { ...options, cursor });
        expect(scan.count).toBe(48);
      } finally {
        index.clear();
      }
    },
  );
  it('discards an interrupted scan and ignores late events from the old watcher', async () => {
    const { root, config, cfg } = await fixture();
    const index = new GalleryIndex();
    const watches: DirectoryWatch[] = [];
    scan.watches = watches;
    const options = { limit: 4, index };
    try {
      scan.before = async () => {
        scan.before = undefined;
        watches[0]?.change();
      };
      const first = await gallery(root, cfg, config, options);
      expect(watches[0]?.signal.aborted).toBe(true);
      const next = { ...options, cursor: first.next_cursor ?? '' };
      const rebuilt = await gallery(root, cfg, config, next);
      expect(rebuilt.items.map((item) => item.name)).toEqual([4, 5, 6, 7].map(filename));
      expect(scan.count).toBe(48);

      watches[0]?.error?.();
      expect(watches[1]?.signal.aborted).toBe(false);
      expect(await gallery(root, cfg, config, next)).toEqual(rebuilt);
      expect(scan.count).toBe(52);

      scan.before = async () => {
        scan.before = undefined;
        watches[1]?.error?.();
      };
      expect(await gallery(root, cfg, config, next)).toEqual(rebuilt);
      expect(watches[1]?.signal.aborted).toBe(true);
      expect(scan.count).toBe(52 + 4 + 24);
    } finally {
      index.clear();
    }
  });
  it('revalidates indexed results after a filter change and releases a cancelled scan', async () => {
    const { root, config, cfg, dir } = await fixture();
    const index = new GalleryIndex();
    const options = { sort: 'largest', limit: 2, index } as const;
    const controller = new AbortController();
    try {
      const first = await gallery(root, cfg, config, options);
      const ids = [0, 1, 2, 3, 4].map(
        (i) => assetReference(root, join(dir, filename(i)), 'image').asset_id,
      );
      for (const id of ids.slice(0, 4)) setTags(config, root, id, ['set']);
      const filtered = await gallery(root, cfg, config, { ...options, tag: 'set' });
      setTags(config, root, ids[2] ?? '', []);
      setTags(config, root, ids[4] ?? '', ['set']);
      const next = await gallery(root, cfg, config, {
        ...options,
        tag: 'set',
        cursor: filtered.next_cursor ?? '',
      });
      expect(next.items.map((x) => x.name)).toEqual([3, 4].map(filename));
      index.clear();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      scan.before = async () => controller.abort();
      await expect(
        gallery(root, cfg, config, { ...options, signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      scan.before = undefined;
      expect(
        (await gallery(root, cfg, config, { ...options, cursor: first.next_cursor ?? '' })).items.map(
          (x) => x.name,
        ),
      ).toEqual([2, 3].map(filename));
    } finally {
      index.clear();
      vi.useRealTimers();
    }
  });
  it('expires the sort index and bypasses a directory that cannot be watched', async () => {
    const { root, config, cfg, dir } = await fixture();
    const index = new GalleryIndex();
    const options = { sort: 'largest', limit: 4, index } as const;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = await gallery(root, cfg, config, options);
      vi.advanceTimersByTime(31000);
      const page = await gallery(root, cfg, config, { ...options, cursor: first.next_cursor ?? '' });
      expect(page.items.map((item) => item.name)).toEqual([4, 5, 6, 7].map(filename));
      expect(scan.count).toBe(48);
      expect(index.begin('missing', page.items, new Set([join(dir, 'missing')]), 1)).toBeUndefined();
    } finally {
      index.clear();
      vi.useRealTimers();
    }
  });
  it('stops scanning after the client leaves', async () => {
    const { root, config, cfg } = await fixture();
    const controller = new AbortController();
    scan.before = async () => controller.abort();
    await expect(gallery(root, cfg, config, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(scan.count).toBeLessThanOrEqual(8);
  });
});
