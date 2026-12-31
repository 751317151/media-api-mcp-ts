import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { parseConfig, starter } from '../src/core/config.js';
import { Gateway } from '../src/gateway.js';
import { gallery } from '../src/media/gallery.js';
import { assetReference } from '../src/media/identity.js';
import { readTags, setTags } from '../src/tasks/directory.js';
import { hash, TaskStore } from '../src/tasks/store.js';
import { sandbox } from './support.js';

const name = (index: number) => `20261230120000-0000000${index}-abc-1.png`;
async function assets(shared = false) {
  const { root, other, config } = await sandbox();
  const cfg = parseConfig({
    ...starter('https://example.org/v1', 'mock', 'studio', 'none'),
    output: 'pictures',
    outputs: { video: 'video', audio: shared ? 'video' : 'audio' },
  });
  const save = () => writeFile(config, JSON.stringify(cfg));
  await save();
  const dir = join(root, cfg.output);
  for (const path of new Set([dir, join(root, cfg.outputs.video), join(root, cfg.outputs.audio)]))
    await mkdir(path);
  const gateway = new Gateway();
  const call = async (tool: string, args: Record<string, unknown>, project = root) => {
    const result = await gateway.call(tool, args, { config, roots: [pathToFileURL(project).href] });
    return result.structuredContent;
  };
  const list = (args: Record<string, unknown> = {}, project = root) =>
    call('media_list_assets', args, project);
  return { root, other, dir, cfg, config, save, call, list };
}

it('continues MCP results after deleting the anchor or inserting newer files, with legacy offsets intact', async () => {
  const { dir, list } = await assets();
  for (const index of [1, 2, 3, 4, 5]) await writeFile(join(dir, name(index)), '');
  const first = await list({ limit: 2 });
  expect(first).toMatchObject({
    total: 5,
    next_offset: 2,
    next_cursor: expect.any(String),
    items: [{ name: name(5) }, { name: name(4) }],
  });
  await rm(join(dir, name(4)));
  const cursor = first?.next_cursor;
  expect(await list({ offset: 2, limit: 1 })).toMatchObject({ items: [{ name: name(2) }] });
  const second = await list({ cursor, offset: 2, limit: 1 });
  expect(second).toMatchObject({ items: [{ name: name(3) }], next_offset: 2, total: 4 });
  await writeFile(join(dir, name(6)), '');
  await writeFile(join(dir, name(7)), '');
  expect(await list({ cursor: second?.next_cursor })).toMatchObject({
    items: [{ name: name(2) }, { name: name(1) }],
    next_cursor: null,
    next_offset: null,
    total: 6,
  });
});

it('normalizes the MCP search like the console and rejects invalid, stale or foreign cursors', async () => {
  const { root, other, dir, list, cfg, config, save } = await assets();
  for (const index of [1, 2, 3]) await writeFile(join(dir, name(index)), '');
  const filter = {
    kind: 'image',
    query: ' ABC ',
    date_from: '2026-12-30',
    date_to: '2026-12-31',
    limit: 1,
  };
  const page = await list(filter);
  expect(page).toMatchObject({ total: 3, next_cursor: expect.any(String) });
  const cursor = String(page?.next_cursor);
  expect(cursor).not.toContain(root);
  const next = { ...filter, cursor, query: 'abc' };
  expect(await list(next)).toMatchObject({ items: [{ name: name(2) }] });
  const consolePage = await gallery(root, cfg, config, { limit: 1 });
  for (const changes of [
    { kind: 'video' },
    { query: 'bc' },
    { tag: 'draft' },
    { date_from: '2026-12-01' },
    { date_to: undefined },
    { cursor: '' },
    { cursor: `${cursor}:x` },
    { cursor: consolePage.next_cursor },
    { cursor: cursor.replace(name(3), 'bad.png') },
  ]) {
    expect(await list({ ...next, ...changes })).toMatchObject({ submitted: false, error_field: 'cursor' });
  }
  expect(await list(next, other)).toMatchObject({ error_field: 'cursor' });
  cfg.output = 'moved';
  await save();
  expect(await list(next)).toMatchObject({ error_field: 'cursor' });
});

const webm = '20261230120000-00000008-abc-1.webm';
const container = Buffer.from('1a45dfa3000000007765626d0000', 'hex');
it('loads tags only for visible MCP assets and skips tag storage on an empty page', async () => {
  const { root, config, dir, list } = await assets();
  const id = (i: number) => assetReference(root, join(dir, name(i)), 'image').asset_id;
  for (const i of [1, 2, 3]) await writeFile(join(dir, name(i)), '');
  setTags(config, root, id(3), ['cover']);
  const store = new TaskStore(config);
  try {
    // 末页的坏记录不应被前两页读取或解析。
    store.db.prepare('INSERT INTO asset_tags VALUES(?,?,?)').run(hash(root), id(1), 'invalid-json');
  } finally {
    store.close();
  }
  const first = await list({ limit: 1 });
  expect(first).toMatchObject({ total: 3, items: [{ asset_id: id(3), tags: ['cover'] }] });
  expect(await list({ cursor: first?.next_cursor, limit: 1 })).toMatchObject({
    items: [{ asset_id: id(2), tags: [] }],
  });
  const tables = vi.spyOn(TaskStore.prototype, 'hasTable');
  try {
    expect(await list({ offset: 3 })).toMatchObject({ total: 3, items: [], next_cursor: null });
    expect(tables).not.toHaveBeenCalledWith('asset_tags');
  } finally {
    tables.mockRestore();
  }
});

it('fetches a full MCP page of WebM aliases in one batch within the project', async () => {
  const { root, other, config, list } = await assets(true);
  const paths = Array.from({ length: 100 }, (_, i) =>
    join(root, 'video', webm.replace('00000008', i.toString(16).padStart(8, '0'))),
  );
  await Promise.all(paths.map((path) => writeFile(path, container)));
  const store = new TaskStore(config);
  try {
    const insert = store.db.prepare('INSERT INTO asset_tags VALUES(?,?,?)');
    store.transaction(() => {
      for (const path of paths) {
        const id = assetReference(root, path, 'audio').asset_id;
        insert.run(hash(root), id, '["old"]');
        insert.run(hash(other), id, '["foreign"]');
      }
    });
  } finally {
    store.close();
  }
  const tables = vi.spyOn(TaskStore.prototype, 'hasTable');
  try {
    expect(await list({ limit: 100 })).toMatchObject({
      total: 100,
      items: paths.reverse().map((path) => ({
        asset_id: assetReference(root, path, 'video').asset_id,
        tags: ['old'],
      })),
      next_cursor: null,
    });
    expect(tables.mock.calls.filter(([name]) => name === 'asset_tags')).toHaveLength(1);
  } finally {
    tables.mockRestore();
  }
});

it('merges old WebM tags on later pages and applies exact tag filters before pagination', async () => {
  const { root, dir, config, list } = await assets(true);
  const path = join(root, 'video', webm);
  await writeFile(path, container);
  const video = assetReference(root, path, 'video').asset_id;
  const audio = assetReference(root, path, 'audio').asset_id;
  setTags(config, root, audio, ['old', 'same']);
  setTags(config, root, video, ['new', 'same']);
  for (const i of [7, 9]) await writeFile(join(dir, name(i)), '');
  const image = assetReference(root, join(dir, name(7)), 'image').asset_id;
  setTags(config, root, image, ['old']);
  const first = await list({ limit: 1 });
  const merged = { asset_id: video, tags: ['new', 'same', 'old'] };
  expect(await list({ cursor: first?.next_cursor, limit: 2 })).toMatchObject({
    total: 3,
    items: [merged, { asset_id: image, tags: ['old'] }],
  });
  const filtered = await list({ tag: 'old', limit: 1 });
  expect(filtered).toMatchObject({ total: 2, items: [merged] });
  expect(await list({ tag: 'old', cursor: filtered?.next_cursor })).toMatchObject({
    total: 2,
    items: [{ asset_id: image, tags: ['old'] }],
    next_cursor: null,
  });
  expect(await list({ tag: 'Old' })).toMatchObject({ total: 0, items: [] });
});

it('assigns a single WebM identity in shared outputs, including direct lookup, tags and kind filters', async () => {
  const { root, cfg, config, list, call } = await assets(true);
  const path = join(root, 'video', webm);
  await writeFile(path, container);
  await writeFile(`${path.slice(0, -1)}a`, container);
  const video = assetReference(root, path, 'video').asset_id;
  const alias = assetReference(root, path, 'audio').asset_id;
  expect(await call('media_set_asset_tags', { asset_id: video, tags: ['Keep'] })).toMatchObject({
    asset_id: video,
  });
  for (const kind of [undefined, 'audio', 'video'] as const) {
    const expected = kind === 'audio' ? [] : [{ kind: 'video', asset_id: video, tags: ['Keep'] }];
    expect(await list({ kind, tag: 'Keep' })).toMatchObject({ items: expected });
    expect(await gallery(root, cfg, config, { kind, tag: 'Keep' })).toMatchObject({ items: expected });
  }
  expect(await list({ kind: 'audio' })).toMatchObject({
    total: 1,
    items: [{ name: `${webm.slice(0, -1)}a` }],
  });
  expect(await gallery(root, cfg, config, { kind: 'audio' })).toMatchObject({ total: 1, all_total: 1 });
  expect(await call('media_get_asset', { asset_id: alias })).toMatchObject({ submitted: false });
  expect(await call('media_set_asset_tags', { asset_id: alias, tags: ['bad'] })).toMatchObject({
    submitted: false,
  });
  expect(await list({ tag: 'keep' })).toMatchObject({ total: 0 });
});

it('reads old audio tags without writing, then replaces both aliases on explicit edits', async () => {
  const { root, config, cfg, list, call } = await assets(true);
  const path = join(root, 'video', webm);
  await writeFile(path, container);
  const video = assetReference(root, path, 'video').asset_id;
  const audio = assetReference(root, path, 'audio').asset_id;
  setTags(config, root, audio, ['old', 'same']);
  expect(await list({ tag: 'old' })).toMatchObject({ items: [{ asset_id: video, tags: ['old', 'same'] }] });
  expect(await call('media_get_asset', { asset_id: video })).toMatchObject({ tags: ['old', 'same'] });
  expect(readTags(config, root)).toEqual(new Map([[audio, ['old', 'same']]]));
  setTags(config, root, video, ['new', 'same']);
  expect(await gallery(root, cfg, config, { tag: 'old' })).toMatchObject({
    items: [{ asset_id: video, tags: ['new', 'same', 'old'] }],
  });
  const context = { config, roots: [pathToFileURL(root).href] };
  await new Gateway().tagAssets([video], ['edited'], context);
  expect(readTags(config, root)).toEqual(new Map([[video, ['edited']]]));
  setTags(config, root, audio, ['retired']);
  await call('media_set_asset_tags', { asset_id: video, tags: [] });
  expect(readTags(config, root).size).toBe(0);
});

it('keeps audio-only legacy WebM and breaks equal name ties across distinct output folders', async () => {
  const { root, list, call } = await assets();
  for (const kind of ['video', 'audio']) await writeFile(join(root, kind, webm), container);
  const first = await list({ limit: 1 });
  expect(first).toMatchObject({ items: [{ kind: 'video' }], total: 2, next_cursor: expect.any(String) });
  await rm(join(root, 'video', webm));
  const audio = assetReference(root, join(root, 'audio', webm), 'audio').asset_id;
  expect(await list({ cursor: first?.next_cursor })).toMatchObject({
    items: [{ kind: 'audio', asset_id: audio }],
    next_cursor: null,
  });
  expect(await call('media_get_asset', { asset_id: audio })).toMatchObject({ mime: 'audio/webm' });
});
