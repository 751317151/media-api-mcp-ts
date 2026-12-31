import { expect, it, vi } from 'vitest';
import { dueTasks, listTasks, taskSnapshot } from '../src/tasks/directory.js';
import { hash, TaskStore } from '../src/tasks/store.js';
import { sandbox } from './support.js';

it('selects only due worker receipts in expiry order, preserving retry deadlines and MCP paging', async () => {
  const { root, config, other } = await sandbox();
  const now = Date.now();
  expect(dueTasks(config, root, now)).toEqual([]);
  const store = new TaskStore(config);
  try {
    const insert = store.db.prepare(
      'INSERT INTO receipts(code,scope,created,expires,protected,pid) VALUES(?,?,?,?,?,?)',
    );
    const add = (id: string, expires = 90000, pid: number | null = null, age = 100, folder = root) =>
      insert.run(id, hash(folder), now - age, now + expires, new Uint8Array(1), pid);
    add('other', 90000, null, 100, other);
    add('expired', 0);
    add('future', 90000, null, -600000);
    add('active', 90000, process.pid);
    add('flow');
    add('later');
    add('deferred');
    add('oldest', 90000, null, 500);
    add('urgent', 30000);
    add('download');
    store.db.exec("INSERT INTO flow_receipts VALUES('flow','s')");
    const info = store.db.prepare('INSERT INTO task_info VALUES(?,?,?,NULL)');
    info.run('later', 'poll', now + 10000);
    info.run('deferred', 'content', now);
    info.run('urgent', 'poll', now);
    info.run('download', 'download', null);
    store.db.prepare('INSERT INTO task_retry VALUES(?,?)').run('deferred', now + 20000);
  } finally {
    store.close();
  }
  expect(dueTasks(config, root, now)).toEqual([
    { task_id: 'urgent', expires: now + 30000 },
    { task_id: 'oldest', expires: now + 90000 },
    { task_id: 'download', expires: now + 90000 },
  ]);
  expect(dueTasks(config, root, now + 20000).map((row) => row.task_id)).toEqual(
    expect.arrayContaining(['later', 'deferred']),
  );
  const snapshot = taskSnapshot(config, root);
  expect(snapshot.map((row) => row.task_id).sort()).toEqual([
    'active',
    'deferred',
    'download',
    'flow',
    'later',
    'oldest',
    'urgent',
  ]);
  for (const status of [undefined, 'pending', 'in_use', 'download'] as const) {
    const rows = snapshot.filter((item) => !status || item.status === status);
    for (const offset of [0, 2, 100])
      expect(listTasks(config, root, { offset, status, limit: 2 })).toEqual({
        items: rows.slice(offset, offset + 2),
        total: rows.length,
        next_offset: offset + 2 < rows.length ? offset + 2 : null,
      });
  }
});

it('checks an owner once per pass, releases stale PIDs and honors the later of both delays', async () => {
  const { root, config } = await sandbox();
  const now = Date.now();
  const store = new TaskStore(config);
  try {
    for (const code of ['a', 'b']) {
      store.db
        .prepare('INSERT INTO receipts(code,scope,created,expires,protected,pid) VALUES (?,?,?,?,?,?)')
        .run(code, hash(root), now, now + 10000, new Uint8Array(1), process.pid);
      store.db.prepare('INSERT INTO task_info VALUES(?,?,?,NULL)').run(code, 'poll', now + 2000);
      store.db.prepare('INSERT INTO task_retry VALUES(?,?)').run(code, now + 1000);
    }
  } finally {
    store.close();
  }
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  try {
    expect(dueTasks(config, root, now + 1500)).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(dueTasks(config, root, now + 2000).map((row) => row.task_id)).toEqual(['b', 'a']);
    expect(probe).toHaveBeenCalledExactlyOnceWith(process.pid, 0);
  } finally {
    probe.mockRestore();
  }
});

it('retains pre-migration receipts with no auxiliary tables', async () => {
  const { root, config } = await sandbox();
  const now = Date.now();
  const store = new TaskStore(config);
  try {
    store.db.exec(
      'DROP TABLE task_info; DROP TABLE task_retry; DROP TABLE flow_receipts; DROP TABLE task_cancel;',
    );
    store.db
      .prepare('INSERT INTO receipts(code,scope,created,expires,protected) VALUES(?,?,?,?,?)')
      .run('legacy', hash(root), now, now + 50000, new Uint8Array(1));
  } finally {
    store.close();
  }
  expect(dueTasks(config, root, now)).toEqual([{ task_id: 'legacy', expires: now + 50000 }]);
  expect(listTasks(config, root, {})).toMatchObject({
    items: [{ task_id: 'legacy', status: 'pending' }],
    total: 1,
  });
});
