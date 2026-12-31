// 使用临时空文件和虚拟回执。比较同一进程中的基准路径与优化路径，耗时不作为 CI 门槛。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, starter } from '../dist/core/config.js';
import { GalleryIndex, gallery } from '../dist/media/gallery.js';
import { dueTasks, listTasks, readTasks, taskSnapshot } from '../dist/tasks/directory.js';
import { hash, readStore, TaskStore } from '../dist/tasks/store.js';

async function median(run) {
  await run();
  const times = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  return Number(times.sort((a, b) => a - b)[4].toFixed(2));
}
async function compare(label, baseline, optimized) {
  assert.deepEqual(await optimized(), await baseline(), label);
  const full = await median(baseline);
  const fast = await median(optimized);
  console.log(label, { baseline_ms: full, optimized_ms: fast });
}

async function measureGallery(root, config) {
  const cfg = parseConfig(starter('https://example.org/v1', 'offline', 'demo', 'none'));
  const dir = join(root, cfg.output);
  await mkdir(dir, { recursive: true });
  for (let i = 0; i < 2400; i += 16)
    await Promise.all(
      Array.from({ length: 16 }, (_, j) => {
        const name = `20261230120000-${(i + j).toString(16).padStart(8, '0')}-abc-1.png`;
        return writeFile(join(dir, name), '');
      }),
    );
  const index = new GalleryIndex();
  try {
    for (const sort of ['newest', 'largest']) {
      const first = await gallery(root, cfg, config, { limit: 120, sort, index });
      assert.equal(first.total, 2400);
      assert.ok(first.next_cursor);
      const options = { limit: 120, sort, cursor: first.next_cursor };
      const read = () => gallery(root, cfg, config, options);
      const page = await read();
      assert.equal(page.next_offset, 240);
      await compare(`Gallery page 2 (120/2400, ${sort})`, read, () =>
        gallery(root, cfg, config, { ...options, index }),
      );
    }
  } finally {
    index.clear();
  }
}

async function measureReceipts(root, config) {
  const db = new TaskStore(config);
  const now = Date.now();
  try {
    const scope = hash(root);
    const insert = db.db.prepare(
      'INSERT INTO receipts(code,scope,created,expires,protected) VALUES (?,?,?,?,?)',
    );
    const info = db.db.prepare('INSERT INTO task_info(code,kind,next_poll) VALUES(?,?,?)');
    db.transaction(() => {
      for (let i = 0; i < 10000; i++) {
        const id = i.toString(16).padStart(32, '0');
        insert.run(id, scope, now - i, now + 3600000, new Uint8Array(1));
        info.run(id, 'poll', now + 1800000);
      }
    });
  } finally {
    db.close();
  }
  assert.equal(taskSnapshot(config, root).length, 10000);
  assert.deepEqual(dueTasks(config, root, now), []);
  await compare(
    'Worker (0 due/10000)',
    () => taskSnapshot(config, root).filter((row) => row.next_poll_at <= now),
    () => dueTasks(config, root, now),
  );
  const args = { limit: 10 };
  await compare(
    'MCP tasks (10/10000)',
    () => readStore(config, (store) => readTasks(store, root, args)),
    () => listTasks(config, root, args),
  );
}

const base = await realpath(await mkdtemp(join(tmpdir(), 'media-bench-')));
const root = join(base, 'project');
const config = join(base, 'settings', 'config.json');
try {
  console.log('Median of 9 runs after warmup', process.platform, process.version);
  await measureGallery(root, config);
  await measureReceipts(root, config);
} finally {
  await rm(base, { recursive: true, force: true, maxRetries: 4 });
}
