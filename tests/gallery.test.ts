import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gallery } from '../src/console-state.js';
import { outputFor, parseConfig, starter } from '../src/core/config.js';
import { Gateway } from '../src/gateway.js';
import { assetReference } from '../src/media/catalog.js';
import { readTags, setTags } from '../src/tasks/directory.js';
import { makePng, sandbox } from './support.js';

const scan = vi.hoisted(() => ({
  count: 0,
  active: 0,
  peak: 0,
  before: undefined as ((file: string) => Promise<void>) | undefined,
}));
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
  Object.assign(scan, { count: 0, active: 0, peak: 0, before: undefined });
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
