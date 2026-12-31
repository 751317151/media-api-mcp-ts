import { randomBytes } from 'node:crypto';
import { readFile, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { protect, unprotect } from '../src/tasks/protection.js';
import { type Receipt, TaskStore, taskPath } from '../src/tasks/store.js';
import { sandbox } from './support.js';

function entry(output: string): Receipt {
  return {
    kind: 'poll',
    output,
    value: 'PRIVATE_JOB',
    action: 'image',
    profile: 'studio',
    model: 'model',
    endpoint: 'https://private.example/api/{id}',
    n: 2,
    covered: [],
    mapping: { url: 'list.*.url', base64: '' },
  };
}
function setup(config: string, readOnly = false) {
  const store = new TaskStore(config, readOnly);
  onTestFinished(() => store.close());
  return store;
}

describe('protected recovery records and task history', () => {
  it('retains duplicate guards for seven days even with usage history disabled', async () => {
    const { config, root } = await sandbox();
    const store = setup(config);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = store.reserve(root, 'request-test', 'digest');
      expect(first.key).toBeTruthy();
      clock.mockReturnValue(start + 7 * 86400000 - 1);
      store.sweep(0);
      expect(store.reserve(root, 'request-test', 'digest')).toMatchObject({
        conflict: false,
        status: 'unconfirmed',
      });
      clock.mockReturnValue(start + 7 * 86400000);
      store.sweep(0);
      expect(store.reserve(root, 'request-test', 'digest').key).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });
  beforeEach(() => vi.stubEnv('MEDIA_API_TASK_KEY', randomBytes(32).toString('base64')));
  it('uses WAL so a read-only connection can read while another writer is open', async () => {
    const { config, root } = await sandbox();
    const writer = setup(config);
    expect(writer.db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    writer.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    const reader = setup(config, true);
    expect(reader.history(root, 10).total).toBe(1);
  });
  it.each([{ contentReady: true }, { covered: ['0'] }])(
    'repairs old pickup metadata from %j without losing its deadline',
    async (saved) => {
      const { root, config } = await sandbox();
      const store = setup(config);
      const due = Date.now() + 20000;
      const legacy = await store.begin(
        root,
        { ...entry(root), ...saved },
        3600,
        undefined,
        undefined,
        undefined,
        due,
      );
      store.progress(legacy.code, 90, 51);
      store.release(legacy);
      const next = setup(config);
      const claim = await next.claim(root, legacy.code, undefined, true);
      expect(claim.entry.contentReady).toBe(true);
      expect(
        next.db.prepare('SELECT kind,next_poll,progress FROM task_info WHERE code=?').get(legacy.code),
      ).toMatchObject({ kind: 'content', next_poll: null, progress: null });
      expect(next.retryAt(legacy.code, true)).toBe(due);
    },
  );
  it('rolls back the pickup stage if the public task update fails', async () => {
    const { root, config } = await sandbox();
    const store = setup(config);
    const job = await store.begin(root, entry(root), 3600);
    store.progress(job.code, 10, 32);
    store.db.exec(
      "CREATE TRIGGER reject_stage BEFORE UPDATE ON task_info BEGIN SELECT RAISE(ABORT,'stage unavailable'); END",
    );
    job.entry.contentReady = true;
    await expect(store.update(job)).rejects.toThrow(/stage unavailable/);
    store.release(job);
    const restored = await store.claim(root, job.code);
    expect(restored.entry.contentReady).toBeUndefined();
    expect(
      store.db.prepare('SELECT kind,progress FROM task_info WHERE code=?').get(job.code),
    ).toMatchObject({ kind: 'poll', progress: 32 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it.runIf(process.platform === 'win32')(
    'round trips protected local data using Windows DPAPI',
    async () => {
      vi.stubEnv('MEDIA_API_TASK_KEY', undefined);
      const blob = await protect('test-id', 'fake task');
      expect(blob[0]).toBe(2);
      expect(await unprotect('test-id', blob)).toBe('fake task');
    },
  );
  it('protects signed URLs, binds authentication to a local code and rejects malformed keys', async () => {
    const bytes = await protect('a', 'SECRET');
    expect(Buffer.from(bytes).includes('SECRET')).toBe(false);
    expect(await unprotect('a', bytes)).toBe('SECRET');
    await expect(unprotect('b', bytes)).rejects.toThrow();
    vi.stubEnv('MEDIA_API_TASK_KEY', 'not-valid');
    await expect(protect('c', 'data')).rejects.toThrow();
  });
  it('survives a restart, enforces single-owner and project isolation, and preserves checkpoints', async () => {
    const { config, root, other } = await sandbox();
    const a = setup(config);
    const b = setup(config);
    const claim = await a.begin(root, entry(root), 3600);
    expect(claim.code).toMatch(/^[a-f0-9]{32}$/);
    expect(b.pending(root)).toEqual([claim.code]);
    expect(b.pending(other)).toEqual([]);
    await expect(b.claim(root, claim.code)).rejects.toThrow(/in use/);
    claim.entry.covered.push('1');
    await a.update(claim);
    a.release(claim);
    a.close();
    await expect(b.claim(other, claim.code)).rejects.toThrow();
    await expect(b.claim(root, '../bad')).rejects.toThrow();
    const restored = await b.claim(root, claim.code);
    expect(restored.entry.covered).toEqual(['1']);
    b.release(restored);
    b.close();
    const file = await readFile(taskPath(config));
    for (const secret of ['PRIVATE_JOB', 'private.example', root])
      expect(file.includes(secret)).toBe(false);
    const c = setup(config);
    const ticket = await c.claim(root, claim.code);
    c.retire(ticket);
    c.release(ticket);
    expect(c.pending(root)).toEqual([]);
    await expect(c.claim(root, claim.code)).rejects.toThrow();
  });
  it('does not extend a recovery lifetime when saving progress, tolerates small clock drift', async () => {
    const { config, root } = await sandbox();
    const a = setup(config);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const claim = await a.begin(root, entry(root), 60);
    clock.mockReturnValue(now - 59000);
    expect(a.pending(root)).toHaveLength(1);
    clock.mockReturnValue(now + 59000);
    await a.update(claim);
    a.release(claim);
    clock.mockReturnValue(now + 61000);
    expect(a.pending(root)).toEqual([]);
    await expect(a.claim(root, claim.code)).rejects.toThrow();
    a.sweep(30);
  });
  it('keeps minimal project-scoped history, supports expiry and ignores a disabled history', async () => {
    const { config, root, other } = await sandbox();
    const a = setup(config);
    const id = a.record(
      root,
      { profile: 'studio', action: 'image', status: 'pending', count: 2, cost: 0.1 },
      30,
    );
    a.finish(id, 'completed', 2);
    a.record(root, { profile: 'studio', action: 'video', status: 'failed', count: 1 }, 0);
    expect(a.history(root, 10).items).toHaveLength(1);
    expect(a.history(root, 10).items[0]).toMatchObject({ status: 'completed', saved: 2 });
    expect(a.history(root, 10).estimated_usd).toBeCloseTo(0.1);
    expect(a.history(other, 10).items).toEqual([]);
    a.sweep(0);
    expect(a.history(root, 10).items).toEqual([]);
  });
  it('refuses a redirected task database', async () => {
    const { config, other } = await sandbox();
    await symlink(other, join(dirname(config), 'redirected'), 'junction');
    expect(() => setup(join(dirname(config), 'redirected', 'app.json'))).toThrow();
  });
  it('filters expired history on reads even before a write can sweep it', async () => {
    const { root, config } = await sandbox();
    const store = setup(config);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    store.record(root, { profile: 'old', action: 'audio', status: 'pending', count: 1, cost: 0.2 }, 30);
    clock.mockReturnValue(now + 3 * 86400000);
    store.record(root, { profile: 'current', action: 'music', status: 'pending', count: 1, cost: 0.4 }, 30);
    expect(store.history(root, 20, 2)).toMatchObject({
      total: 1,
      priced: 1,
      estimated_usd: 0.4,
      items: [{ profile: 'current' }],
    });
  });
  it('reports aggregate batch status across separate recovery attempts', async () => {
    const { config, root } = await sandbox();
    const store = setup(config);
    const id = store.record(
      root,
      { profile: 'studio', action: 'image', count: 3, status: 'pending', cost: 0.05 },
      30,
    );
    store.finish(id, 'partial', 1);
    store.finish(id, 'failed', 0);
    expect(store.history(root, 10).items[0]).toMatchObject({ status: 'partial', saved: 1 });
    store.finish(id, 'completed', 1);
    expect(store.history(root, 10).items[0]).toMatchObject({ status: 'partial', saved: 2 });
    store.finish(id, 'completed', 1);
    expect(store.history(root, 10)).toMatchObject({
      items: [{ status: 'completed', saved: 3 }],
      total: 1,
      estimated_usd: 0.05,
    });
  });
});
