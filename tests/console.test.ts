import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { consoleServer } from '../src/console.js';
import { parseConfig, resolveModel, starter } from '../src/core/config.js';
import { taskSnapshot } from '../src/tasks/directory.js';
import { usageReport } from '../src/tasks/limits.js';
import { recordFor } from '../src/tasks/session.js';
import { hash, TaskStore } from '../src/tasks/store.js';
import { makePng, sandbox, wav } from './support.js';

async function fixture() {
  const paths = await sandbox();
  const { root, config } = paths;
  const { server, url } = await consoleServer(root, 0, config);
  const token = new URL(url).hash.slice(1);
  const base = new URL(url).origin;
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const call = (path: string, body?: unknown, method = body ? 'PUT' : 'GET') =>
    fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, Origin: base, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  const restore = (body: unknown) => call('/api/config/restore', body, 'POST');
  return { ...paths, call, restore, base, token };
}
describe('local operator console', () => {
  it('reports cancellation only for idle poll receipts matching the configured routes without opening them', async () => {
    const { config, root, call } = await fixture();
    const key = randomBytes(32).toString('base64');
    vi.stubEnv('MEDIA_API_TASK_KEY', key);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const poll = { path: 'jobs/{id}', cancel: { method: 'POST', path: 'private-cancel/{id}' } };
    const raw = {
      version: 2,
      default: 'studio',
      profiles: {
        studio: {
          base_url: 'https://example.org/v1',
          auth: { type: 'none' },
          model: 'one',
          images: { generate: { path: 'images/generations', poll } },
        },
      },
    };
    await writeFile(config, JSON.stringify(raw));
    const target = resolveModel(parseConfig(raw), 'image', {});
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    const entry = recordFor(target, join(root, 'art_source/images'), 1, 'poll', 'PRIVATE_JOB');
    const job = await store.begin(root, entry, 3600);
    const list = async (route = '/api/activity') => (await (await call(route)).json()).tasks;
    expect(await list()).toMatchObject([{ status: 'in_use', cancellable: false }]);
    store.release(job);
    const unsupported = await store.begin(root, { ...entry, cancelEndpoint: undefined }, 3600);
    store.release(unsupported);
    const download = await store.begin(root, { ...entry, kind: 'download' }, 3600);
    store.release(download);
    const pickup = await store.begin(root, { ...entry, contentReady: true }, 3600);
    store.release(pickup);
    vi.stubEnv('MEDIA_API_TASK_KEY', 'unavailable');
    for (const route of ['/api/activity', '/api/state', '/api/state?paged=1']) {
      const tasks = await list(route);
      expect(tasks).toMatchObject([
        { task_id: pickup.code, content_pending: true, cancellable: false },
        { status: 'download', cancellable: false },
        { task_id: unsupported.code, cancellable: false },
        { task_id: job.code, cancellable: true },
      ]);
      expect(JSON.stringify(tasks)).not.toMatch(/private-cancel|PRIVATE_JOB|example.org|binding/);
    }
    poll.cancel.method = 'DELETE';
    await writeFile(config, JSON.stringify(raw));
    expect((await list()).at(-1).cancellable).toBe(false);
    poll.cancel.method = 'POST';
    await writeFile(config, JSON.stringify(raw));
    store.db.exec('DROP TABLE task_cancel');
    expect((await list()).at(-1).cancellable).toBe(false);
    store.db.prepare('DELETE FROM task_info WHERE code=?').run(job.code);
    vi.stubEnv('MEDIA_API_TASK_KEY', key);
    const next = new TaskStore(config);
    onTestFinished(() => next.close());
    const claim = await next.claim(root, job.code);
    next.release(claim);
    expect((await list()).at(-1)).toMatchObject({ kind: 'poll', cancellable: true });
    const ready = await next.claim(root, job.code);
    ready.entry.contentReady = true;
    await next.update(ready);
    next.release(ready);
    expect((await list()).at(-1)).toMatchObject({ content_pending: true, cancellable: false });
  });
  it('clears retained history immediately when disabled without another submission', async () => {
    const { config, root, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    const before = await (await call('/api/state')).json();
    expect(before.history.total).toBe(1);
    const blocked = await call('/api/config', {
      revision: before.revision,
      config: { ...cfg, history_days: 0 },
    });
    expect(blocked.status).toBe(400);
    expect(store.history(root, 10).total).toBe(1);
    const off = await call('/api/config', {
      revision: before.revision,
      config: { ...cfg, history_days: 0 },
      confirm_history: true,
    });
    expect(off.status).toBe(200);
    expect(store.history(root, 10).total).toBe(0);
    const stillOff = await call('/api/config', {
      revision: (await off.json()).revision,
      config: { ...cfg, history_days: 0 },
    });
    expect(stillOff.status).toBe(200);
    const on = await call('/api/config', { revision: (await stillOff.json()).revision, config: cfg });
    expect((await on.json()).history.total).toBe(0);
  });
  it('distinguishes a published config from a failed history cleanup and retries on refresh', async () => {
    const { config, root, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    const original = JSON.stringify(cfg);
    await writeFile(config, original);
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    const { revision } = await (await call('/api/state')).json();
    store.db.exec(
      "CREATE TRIGGER deny_cleanup BEFORE DELETE ON history BEGIN SELECT RAISE(ABORT,'PRIVATE_ERROR'); END",
    );
    const response = await call('/api/config', {
      revision,
      config: { ...cfg, history_days: 0 },
      confirm_history: true,
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      code: 'history_cleanup_failed',
      error: expect.stringMatching(/配置已保存.*历史.*刷新/),
    });
    expect(await readFile(`${config}.bak`, 'utf8')).toBe(original);
    expect(JSON.parse(await readFile(config, 'utf8')).history_days).toBe(0);
    expect(store.history(root, 10).total).toBe(1);
    store.db.exec('DROP TRIGGER deny_cleanup');
    expect((await call('/api/state')).status).toBe(200);
    expect(store.history(root, 10).total).toBe(0);
  });
  it.each(['save', 'recreate', 'restore'])(
    'requires confirmation and prunes only older records across projects on %s, even between sweeps',
    async (mode) => {
      const { config, root, call, restore } = await fixture();
      const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
      const original = JSON.stringify({ ...cfg, history_days: 90 });
      const next = JSON.stringify(cfg);
      await writeFile(config, original);
      if (mode === 'restore') await writeFile(`${config}.bak`, next);
      const store = new TaskStore(config);
      onTestFinished(() => store.close());
      const projects = [root, join(root, 'other')];
      for (const project of projects) {
        const info = { profile: 'studio', action: 'image', count: 1, status: 'completed' } as const;
        const old = store.record(project, info, 90);
        store.db.prepare('UPDATE history SET created=? WHERE id=?').run(Date.now() - 45 * 86400000, old);
        store.record(project, info, 90);
      }
      let snapshot = await (await call('/api/state')).json();
      expect(snapshot.history.total).toBe(2);
      if (mode === 'recreate') {
        snapshot = await (
          await call('/api/config', { revision: snapshot.revision, profile: 'studio' }, 'DELETE')
        ).json();
        expect(snapshot.config).toBeNull();
        expect(snapshot.history_may_exist).toBe(true);
      }
      const apply = (confirm_history?: boolean) => {
        const input = { revision: snapshot.revision, confirm_history };
        return mode === 'restore'
          ? restore({ ...input, backup_revision: snapshot.backup.revision })
          : call('/api/config', { ...input, config: cfg });
      };
      expect((await apply()).status).toBe(400);
      for (const project of projects) expect(store.history(project, 10, 90).total).toBe(2);
      expect(existsSync(config)).toBe(mode !== 'recreate');
      expect((await apply(true)).status).toBe(200);
      for (const project of projects) expect(store.history(project, 10, 90).total).toBe(1);
      expect(await readFile(`${config}.bak`, 'utf8')).toBe(original);
    },
  );
  it('quotes effective durations including hidden controls and defaults without contacting providers', async () => {
    const { config, call, base, token } = await fixture();
    const profile = {
      base_url: 'https://example.org/v1',
      model: 'demo',
      auth: { type: 'none' },
      videos: { duration: 3, generate: { path: 'movie', body: { message: '{{prompt}}' } } },
      audio: { generate: { path: 'sound' }, speech: { path: 'speech' }, music: { path: 'music' } },
    };
    await writeFile(
      config,
      JSON.stringify({
        version: 2,
        default: 'studio',
        profiles: { studio: profile },
        budget: { max_duration_seconds: 4 },
      }),
    );
    const { revision } = await (await call('/api/state')).json();
    async function quote(capability: string, duration?: number) {
      const response = await fetch(`${base}/api/quote`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'If-Match': revision,
        },
        body: JSON.stringify({ profile: 'studio', model: 'demo', capability, duration }),
      });
      expect(response.status).toBe(200);
      return response.json();
    }
    for (const capability of ['video', 'audio', 'music'])
      expect(await quote(capability)).toMatchObject({
        error_code: 'budget_exceeded',
        error_field: 'duration',
      });
    expect(await quote('audio', 4)).not.toHaveProperty('error_code');
    expect(await quote('speech')).not.toHaveProperty('error_code');
  });
  it('keeps the correct recovery tool for older receipts past the first 100 tasks', async () => {
    const { root, config, call } = await fixture();
    await writeFile(config, JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none')));
    const store = new TaskStore(config);
    const oldest = '0'.repeat(32);
    try {
      const now = Date.now();
      store.transaction(() => {
        const row = store.db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,NULL,NULL)');
        for (let i = 0; i < 101; i++) {
          row.run(
            i.toString(16).padStart(32, '0'),
            hash(root),
            now - 101 + i,
            now + 60000,
            Buffer.alloc(1),
          );
        }
        store.db.prepare('INSERT INTO flow_receipts VALUES(?,?)').run(oldest, 'test-step');
      });
    } finally {
      store.close();
    }
    const { tasks, receipts } = await (await call('/api/state')).json();
    expect(receipts).toHaveLength(101);
    expect(tasks).toHaveLength(101);
    expect(tasks.at(-1)).toMatchObject({ task_id: oldest, resume_with: 'media_run_workflow' });
    const paged = await (await call('/api/state?paged=1')).json();
    expect(paged.tasks).toHaveLength(10);
    expect(paged.task_page).toEqual({
      total: 101,
      all_total: 101,
      pollable: 101,
      offset: 0,
      status: 'all',
    });
    expect(paged).not.toHaveProperty('receipts');
    const last = await (await call('/api/activity?offset=100')).json();
    expect(last.tasks).toEqual([tasks.at(-1)]);
    const workflow = await (await call('/api/activity?status=workflow')).json();
    expect(workflow.tasks).toEqual(last.tasks);
    expect(workflow.task_page).toMatchObject({ total: 1, all_total: 101, offset: 0, status: 'workflow' });
    expect(taskSnapshot(config, root)).toHaveLength(101);
  });
  it('keeps polling for hidden pending work and pages history independently from receipts', async () => {
    const { root, other, config, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    const now = Date.now();
    for (let i = 0; i < 13; i++) {
      const id = i.toString(16).padStart(32, '0');
      store.db
        .prepare('INSERT INTO receipts VALUES(?,?,?,?,?,NULL,?)')
        .run(
          id,
          hash(i === 12 ? other : root),
          now - i,
          now + 60000,
          Buffer.alloc(1),
          i === 11 ? process.pid : null,
        );
      store.db
        .prepare('INSERT INTO task_info(code,kind) VALUES(?,?)')
        .run(id, i === 10 ? 'content' : 'download');
      store.record(
        i === 12 ? other : root,
        { profile: 'studio', action: 'image', count: 1, status: 'completed', cost: 0.25 },
        30,
        id,
      );
    }
    const first = await (await call('/api/activity')).json();
    expect(first.tasks).toHaveLength(10);
    expect(first.task_page).toEqual({ total: 12, all_total: 12, pollable: 2, status: 'all', offset: 0 });
    expect(first.history.items).toHaveLength(10);
    expect(first.history).toMatchObject({ total: 12, priced: 12, estimated_usd: 3, offset: 0 });
    expect(first.history.items[0]).not.toHaveProperty('assets');
    const second = await (await call('/api/activity?history_offset=10&status=in_use')).json();
    expect(second.tasks).toMatchObject([{ status: 'in_use', kind: 'download' }]);
    expect(second.history).toMatchObject({ total: 12, offset: 10 });
    expect(second.history.items).toHaveLength(2);
    expect(new Set([...first.history.items, ...second.history.items].map((item) => item.id)).size).toBe(12);
    const pending = await (await call('/api/activity?status=pending')).json();
    expect(pending.tasks).toMatchObject([{ status: 'pending', content_pending: true }]);
    const downloads = await (await call('/api/activity?status=download&offset=10')).json();
    expect(downloads.tasks).toHaveLength(0);
    expect(downloads.task_page).toMatchObject({ total: 10, all_total: 12, pollable: 2 });
    await writeFile(config, JSON.stringify({ ...cfg, history_days: 0, budget: { daily_usd: 1 } }));
    const updated = await (await call('/api/activity')).json();
    expect(updated.revision).not.toBe(first.revision);
    expect(updated.history.items).toHaveLength(0);
    expect(updated.usage.daily_remaining_usd).toBe(1);
    for (const query of ['offset=-1', 'history_offset=1.5', 'offset=9007199254740992', 'status=invalid'])
      expect((await call(`/api/activity?${query}`)).status).toBe(400);
  });
  it('aggregates seven UTC days across a month boundary, retaining empty days and unknown prices', async () => {
    const { config } = await sandbox();
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    const day = 86400000,
      now = Date.UTC(2026, 2, 1);
    const add = store.db.prepare('INSERT INTO usage_limits VALUES(?,?,?,?,NULL)');
    add.run('old', now - 6 * day - 1, 999999, 'old');
    add.run('first', now - 6 * day, 1000, 'first');
    add.run('yesterday', now - 1, 25000, 'studio');
    add.run('unknown', now, null, 'unknown');
    add.run('one', now, 10000, 'studio');
    add.run('two', now, 15000, 'studio');
    const usage = usageReport({ monthly_usd: 1 }, store, now);
    expect(usage.daily.map((item) => item.used_usd)).toEqual([0.001, 0, 0, 0, 0, 0.025, 0.025]);
    expect(usage.daily.at(0)?.date).toBe('2026-02-23');
    expect(usage.daily.at(-1)?.date).toBe('2026-03-01');
    expect(usage.monthly_remaining_usd).toBe(0.975);
    expect(usage.profiles).toEqual({ studio: { daily_used_usd: 0.025, monthly_used_usd: 0.025 } });
  });
  it('serializes edits across console instances and refuses busy or unrelated backups', async () => {
    const { config, call, root } = await fixture();
    const other = await consoleServer(root, 0, config);
    onTestFinished(() => {
      other.server.closeAllConnections();
      other.server.close();
    });
    const token = new URL(other.url).hash.slice(1);
    const base = new URL(other.url).origin;
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    const { revision } = await (await call('/api/state')).json();
    const modify = (days: number) => ({ revision, config: { ...cfg, history_days: days } });
    const pair = await Promise.all([
      call('/api/config', modify(10)),
      fetch(`${base}/api/config`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(modify(20)),
      }),
    ]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(JSON.parse(await readFile(`${config}.bak`, 'utf8'))).toEqual(cfg);
    const next = await (await call('/api/state')).json();
    await writeFile(`${config}.bak`, 'unrelated');
    expect((await call('/api/config', { revision: next.revision, config: cfg })).status).toBe(400);
    expect(await readFile(`${config}.bak`, 'utf8')).toBe('unrelated');
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(next.config);
  });
  it('preserves an existing empty backup until it has been checked by the user', async () => {
    const { config, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    await writeFile(`${config}.bak`, '');
    const { revision } = await (await call('/api/state')).json();
    expect((await call('/api/config', { revision, config: { ...cfg, history_days: 5 } })).status).toBe(400);
    expect(await readFile(`${config}.bak`, 'utf8')).toBe('');
    expect(await readFile(config, 'utf8')).toBe(JSON.stringify(cfg));
  });
  it('recovers a stale config lock left by an exited process', async () => {
    const { config, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    const { revision } = await (await call('/api/state')).json();
    const lockPath = `${config}.lock`;
    await writeFile(lockPath, '2147483647');
    expect((await call('/api/config', { revision, config: cfg })).status).toBe(200);
    expect(existsSync(lockPath)).toBe(false);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(cfg);
  });
  it('keeps a live config lock and explains how to clear an abandoned one', async () => {
    const { config, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    const { revision } = await (await call('/api/state')).json();
    const lockPath = `${config}.lock`;
    await writeFile(lockPath, String(process.pid));
    const busy = await call('/api/config', { revision, config: cfg });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: expect.stringContaining(lockPath) });
    expect(await readFile(lockPath, 'utf8')).toBe(String(process.pid));
  });
  it('waits out a fresh empty lock and clears an abandoned empty lock after the grace period', async () => {
    const { config, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    const { revision } = await (await call('/api/state')).json();
    const lockPath = `${config}.lock`;
    await writeFile(lockPath, '');
    expect((await call('/api/config', { revision, config: cfg })).status).toBe(409);
    const old = new Date(Date.now() - 120_000);
    await utimes(lockPath, old, old);
    expect((await call('/api/config', { revision, config: cfg })).status).toBe(200);
    expect(existsSync(lockPath)).toBe(false);
  });
  it('sweeps expired receipts and old history when the console state is read', async () => {
    const { config, root, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    const store = new TaskStore(config);
    try {
      const now = Date.now();
      store.db
        .prepare('INSERT INTO receipts VALUES(?,?,?,?,?,NULL,NULL)')
        .run('a'.repeat(32), hash(root), now - 1000, now - 1, Buffer.alloc(1));
      store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
      store.db.prepare('UPDATE history SET created=?').run(now - 31 * 86400000);
    } finally {
      store.close();
    }
    const body = await (await call('/api/state')).json();
    expect(body.receipts).toEqual([]);
    expect(body.history.total).toBe(0);
    const check = new TaskStore(config);
    try {
      expect(check.db.prepare('SELECT COUNT(*) AS n FROM receipts').get()).toMatchObject({ n: 0 });
      expect(check.db.prepare('SELECT COUNT(*) AS n FROM history').get()).toMatchObject({ n: 0 });
    } finally {
      check.close();
    }
  });
  it('requires authorization and serves only fixed static paths and same-origin JSON', async () => {
    const { base, call, token } = await fixture();
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/api/state`, {
          headers: { Origin: 'https://other.test', Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(403);
    expect((await call('/api/no')).status).toBe(404);
    expect((await call('/package.json')).status).toBe(404);
    const first = await call('/api/state');
    expect(Object.keys((await (await call('/api/presets')).json()).profiles)).toEqual([
      'openai',
      'gemini',
      'flux',
      'runway',
      'elevenlabs',
      'mengma',
    ]);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(await first.json()).toMatchObject({ config: null, models: [], receipts: [] });
  });
  it('checks schema, preserves existing config and protects external edits', async () => {
    const { config, call } = await fixture();
    const initial = await (await call('/api/state')).json();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    const r = await call('/api/config', { revision: initial.revision, config: cfg });
    expect(r.status).toBe(200);
    const saved = await r.json();
    expect(saved.models.map((m: { capability: string }) => m.capability)).toEqual([
      'image',
      'image_to_image',
      'edit',
    ]);
    expect(saved.config).toEqual(cfg);
    const bad = { ...cfg, password: 'PRIVATE_TOKEN' };
    const invalid = await call('/api/config', { revision: saved.revision, config: bad });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain('PRIVATE_TOKEN');
    const updated = { ...cfg, history_days: 7 };
    expect((await call('/api/config', { revision: saved.revision, config: updated })).status).toBe(200);
    expect(JSON.parse(await readFile(`${config}.bak`, 'utf8'))).toEqual(cfg);
    await writeFile(config, JSON.stringify({ ...cfg, history_days: 90 }));
    expect((await call('/api/config', { revision: saved.revision, config: cfg })).status).toBe(409);
    expect(JSON.parse(await readFile(config, 'utf8')).history_days).toBe(90);
    await writeFile(config, '{"PRIVATE_TOKEN":"secret"}');
    const response = await call('/api/state');
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('PRIVATE_TOKEN');
  });
  it('leaves no staging files or locks if the existing backup cannot be validated', async () => {
    const { config, call } = await fixture();
    const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
    await writeFile(config, JSON.stringify(cfg));
    await writeFile(`${config}.bak`, 'unrelated');
    const { revision } = await (await call('/api/state')).json();
    const result = await call('/api/config', { revision, config: { ...cfg, history_days: 8 } });
    expect(result.status).toBe(400);
    expect((await readdir(dirname(config))).sort()).toEqual(['config.json', 'config.json.bak']);
    expect(await readFile(config, 'utf8')).toBe(JSON.stringify(cfg));
    expect(await readFile(`${config}.bak`, 'utf8')).toBe('unrelated');
  });
  it('rejects replaced backups and unconfirmed retention changes without touching files or history', async () => {
    const { config, root, call, restore: post } = await fixture();
    const original = starter('https://example.org/v1', 'one', 'studio', 'none');
    const local = JSON.stringify(original);
    const candidate = JSON.stringify({ ...original, history_days: 7 });
    const replacement = JSON.stringify({ ...original, history_days: 0 });
    const backup = `${config}.bak`;
    await writeFile(config, local);
    await writeFile(backup, candidate);
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    const projects = [root, join(root, 'other')];
    for (const project of projects)
      store.record(project, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    const epoch = store.historyEpoch();
    const snapshot = await (await call('/api/state')).json();
    const input = { revision: snapshot.revision, backup_revision: snapshot.backup.revision };
    expect((await post({ revision: snapshot.revision })).status).toBe(400);
    expect((await post(input)).status).toBe(400);
    expect(await readFile(backup, 'utf8')).toBe(candidate);
    await writeFile(backup, replacement);
    expect((await post({ ...input, confirm_history: true })).status).toBe(409);
    const updated = await (await call('/api/state')).json();
    expect(updated.backup.history_days).toBe(0);
    const fresh = { revision: snapshot.revision, backup_revision: updated.backup.revision };
    expect((await post({ ...fresh, confirm_history: false })).status).toBe(400);
    expect(await readFile(config, 'utf8')).toBe(local);
    expect(await readFile(backup, 'utf8')).toBe(replacement);
    expect(store.historyEpoch()).toBe(epoch);
    for (const project of projects) expect(store.history(project, 10).total).toBe(1);
    expect((await post({ ...fresh, confirm_history: true })).status).toBe(200);
    for (const project of projects) expect(store.history(project, 10).total).toBe(0);
    expect(await readFile(backup, 'utf8')).toBe(local);
    expect(await readFile(config, 'utf8')).toBe(replacement);
    expect((await readdir(dirname(config))).filter((file) => /[.](part|lock)/.test(file))).toEqual([]);
  });
  it('restores the previous backup with revision protection and keeps the replaced config as backup', async () => {
    const { config, root, call, restore: post } = await fixture();
    const first = starter('https://example.org/v1', 'one', 'studio', 'none');
    const initial = await (await call('/api/state')).json();
    expect(initial.backup).toBeNull();
    const saved = await (await call('/api/config', { revision: initial.revision, config: first })).json();
    expect(saved.backup).toBeNull();
    const second = { ...first, history_days: 7 };
    const updated = await (await call('/api/config', { revision: saved.revision, config: second })).json();
    expect(updated.backup).toMatchObject({ path: `${config}.bak`, revision: saved.revision });
    // 陈旧修订号不会覆盖当前配置，也不会改动备份。
    expect(updated.backup.history_days).toBe(30);
    const stale = await post({ revision: saved.revision, backup_revision: updated.backup.revision });
    expect(stale.status).toBe(409);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(second);
    expect(JSON.parse(await readFile(`${config}.bak`, 'utf8'))).toEqual(first);
    // 恢复后当前配置回到第一份，被替换的第二份保存为新的备份，可再次恢复。
    const restoredResponse = await post({
      revision: updated.revision,
      backup_revision: updated.backup.revision,
    });
    expect(restoredResponse.status).toBe(200);
    const restored = await restoredResponse.json();
    expect(restored.config).toEqual(first);
    expect(restored.revision).toBe(saved.revision);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(first);
    expect(JSON.parse(await readFile(`${config}.bak`, 'utf8'))).toEqual(second);
    expect(restored.backup).toMatchObject({ revision: updated.revision });
    const again = await (
      await post({
        revision: restored.revision,
        backup_revision: restored.backup.revision,
        confirm_history: true,
      })
    ).json();
    expect(again.config).toEqual(second);
    expect(JSON.parse(await readFile(`${config}.bak`, 'utf8'))).toEqual(first);
    // 备份无效或缺失时拒绝恢复，当前配置保持不变；请求体格式错误也返回 400。
    await writeFile(`${config}.bak`, 'unrelated');
    expect((await (await call('/api/state')).json()).backup).toBeNull();
    const invalid = { revision: again.revision, backup_revision: again.backup.revision };
    const broken = await post(invalid);
    expect(broken.status).toBe(400);
    expect(await broken.json()).toEqual({ error: '备份文件不存在或不是有效的媒体配置。' });
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(second);
    await rm(`${config}.bak`);
    expect((await post(invalid)).status).toBe(400);
    expect((await post({ revision: 1 })).status).toBe(400);
    // 当前没有配置文件时，恢复会直接写入备份并移除 .bak。
    await writeFile(`${config}.bak`, JSON.stringify(first));
    await rm(config);
    const empty = await (await call('/api/state')).json();
    const fromEmpty = await post({ revision: empty.revision, backup_revision: empty.backup.revision });
    expect(fromEmpty.status).toBe(200);
    expect((await fromEmpty.json()).backup).toBeNull();
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(first);
    expect(existsSync(`${config}.bak`)).toBe(false);
    // 恢复关闭历史保留的备份时，会同时清理已有提交历史。
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    expect(store.history(root, 10).total).toBe(1);
    await writeFile(`${config}.bak`, JSON.stringify({ ...first, history_days: 0 }));
    const current = await (await call('/api/state')).json();
    const pruned = await post({
      revision: current.revision,
      backup_revision: current.backup.revision,
      confirm_history: true,
    });
    expect(pruned.status).toBe(200);
    expect(store.history(root, 10).total).toBe(0);
  });
  it('lists only published media in the selected workspace and previews an image', async () => {
    const { config, root, base, token, call } = await fixture();
    await writeFile(
      config,
      JSON.stringify({
        ...starter('https://example.org/v1', 'one', 'studio', 'none'),
        outputs: { video: 'art_source/images', audio: 'art_source/images' },
      }),
    );
    const out = join(root, 'art_source/images');
    await mkdir(out, { recursive: true });
    const png = await makePng();
    const name = '20261228123456-12345678-abc-1.png';
    await writeFile(join(out, name), png);
    await writeFile(join(out, 'other.png'), png);
    const { items } = await (await call('/api/files')).json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name, kind: 'image' });
    const preview = await call(`/api/preview/image/${name}`);
    expect(preview.headers.get('Content-Type')).toBe('image/jpeg');
    expect(preview.headers.get('X-Image-Revision')).toMatch(/^[a-f0-9]{64}$/);
    expect((await call('/api/preview/image/other.png')).status).toBe(404);
    const post = (body: unknown) =>
      fetch(`${base}/api/tags`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: base,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    const assetId = items[0].asset_id as string;
    const saved = await post({ asset_id: assetId, tags: ['选片', '草稿', '选片'] });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ asset_id: assetId, tags: ['选片', '草稿'] });
    expect((await (await call('/api/files')).json()).items[0].tags).toEqual(['选片', '草稿']);
    expect((await post({ asset_id: assetId, tags: ['bad\ntag'] })).status).toBe(400);
    const missing = await post({ asset_id: 'unknown-asset', tags: ['x'] });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toBeTruthy();
  });
  it('serves byte ranges for previews and rejects unsatisfiable ranges', async () => {
    const { config, root, base, token } = await fixture();
    await writeFile(
      config,
      JSON.stringify({
        ...starter('https://example.org/v1', 'one', 'studio', 'none'),
        outputs: { video: 'art_source/images', audio: 'art_source/images' },
      }),
    );
    const out = join(root, 'art_source/images');
    await mkdir(out, { recursive: true });
    const png = await makePng();
    const image = '20261228123456-12345678-abc-1.png';
    const audio = '20261228123456-12345678-abc-1.wav';
    await writeFile(join(out, image), png);
    await writeFile(join(out, audio), wav());
    const get = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}`, ...headers } });
    const full = await get(`/api/preview/image/${image}`);
    const original = await get(`/api/preview/image/${image}?view=full`);
    expect(original.headers.get('content-type')).toBe('image/png');
    expect(original.headers.get('X-Image-Revision')).toBe(full.headers.get('X-Image-Revision'));
    expect(Buffer.from(await original.arrayBuffer())).toEqual(png);
    const thumb = await get(`/api/preview/image/${image}?view=thumbnail`);
    expect(thumb.headers.get('content-type')).toBe('image/webp');
    expect(Buffer.from(await thumb.arrayBuffer()).toString('ascii', 8, 12)).toBe('WEBP');
    expect((await fetch(`${base}/api/preview/image/${image}?view=full`)).status).toBe(401);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const jpeg = Buffer.from(await full.arrayBuffer());
    expect(full.headers.get('content-length')).toBe(String(jpeg.length));
    const part = await get(`/api/preview/image/${image}`, { Range: 'bytes=0-9' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 0-9/${jpeg.length}`);
    expect(part.headers.get('content-length')).toBe('10');
    expect(Buffer.from(await part.arrayBuffer())).toEqual(jpeg.subarray(0, 10));
    const bad = await get(`/api/preview/image/${image}`, { Range: `bytes=${jpeg.length}-` });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe(`bytes */${jpeg.length}`);
    const whole = await get(`/api/preview/audio/${audio}`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('audio/wav');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('content-length')).toBe('844');
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(wav());
    const slice = await get(`/api/preview/audio/${audio}`, { Range: 'bytes=10-19' });
    expect(slice.status).toBe(206);
    expect(slice.headers.get('content-range')).toBe('bytes 10-19/844');
    expect(slice.headers.get('content-length')).toBe('10');
    expect(Buffer.from(await slice.arrayBuffer())).toEqual(wav().subarray(10, 20));
    const suffix = await get(`/api/preview/audio/${audio}`, { Range: 'bytes=-4' });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('content-range')).toBe('bytes 840-843/844');
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(wav().subarray(840));
    const open = await get(`/api/preview/audio/${audio}`, { Range: 'bytes=800-' });
    expect(open.status).toBe(206);
    expect(open.headers.get('content-range')).toBe('bytes 800-843/844');
    const invalid = await get(`/api/preview/audio/${audio}`, { Range: 'bytes=5-2' });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('content-range')).toBe('bytes */844');
    expect((await get(`/api/preview/audio/${audio}`, { Range: 'items=0-1' })).status).toBe(416);
  });
  it('serves the console shell with query parameters, static assets and provenance', async () => {
    const { root, config, base } = await sandbox();
    await writeFile(config, JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none')));
    const assets = join(base, 'web');
    await mkdir(join(assets, 'assets'), { recursive: true });
    await writeFile(join(assets, 'index.html'), '<!doctype html><title>console-shell</title>');
    await writeFile(join(assets, 'assets', 'app.js'), 'console.log(1);');
    await writeFile(join(assets, 'assets', 'app.css'), 'body{}');
    const { server, url } = await consoleServer(root, 0, config, assets);
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = new URL(url).origin;
    const token = new URL(url).hash.slice(1);
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const shell = await fetch(`${origin}/?lang=en`);
    expect(shell.status).toBe(200);
    expect(shell.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await shell.text()).toContain('console-shell');
    const js = await fetch(`${origin}/assets/app.js`);
    expect(js.headers.get('Content-Type')).toBe('text/javascript');
    const css = await fetch(`${origin}/assets/app.css`);
    expect(css.headers.get('Content-Type')).toBe('text/css');
    expect((await fetch(`${origin}/assets/other.txt`)).status).toBe(401);
    expect(
      (await fetch(`${origin}/assets/other.txt`, { headers: { Authorization: auth.Authorization } }))
        .status,
    ).toBe(404);
    expect((await fetch(`${origin}/api/state`)).status).toBe(401);
    const wrongType = await fetch(`${origin}/api/config`, {
      method: 'PUT',
      headers: { Authorization: auth.Authorization },
      body: '{}',
    });
    expect(wrongType.status).toBe(400);
    expect(await wrongType.json()).toEqual({ error: '请求须为 JSON。' });
    const invalid = await fetch(`${origin}/api/provenance`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ asset_id: '' }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: '素材 ID 无效。' });
    const unknown = await fetch(`${origin}/api/provenance`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ asset_id: 'unknown-asset' }),
    });
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ status: 'unknown' });
  });
  it('validates console cancellation requests without contacting providers', async () => {
    const { config, base, token } = await fixture();
    await writeFile(config, JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none')));
    const post = (body: unknown, locale?: string) =>
      fetch(`${base}/api/cancel`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: base,
          'Content-Type': 'application/json',
          ...(locale ? { 'X-Media-Locale': locale } : {}),
        },
        body: JSON.stringify(body),
      });
    const invalid = await post({ task_id: 'bad' });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: '任务 ID 无效。' });
    expect(await (await post({ task_id: 'bad' }, 'en')).json()).toEqual({ error: 'Invalid task ID.' });
    const unknown = await post({ task_id: 'a'.repeat(32) });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toBeTruthy();
  });
  it('localizes console errors according to X-Media-Locale', async () => {
    const { base, token } = await fixture();
    const send = (locale?: string) =>
      fetch(`${base}/api/config`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: base,
          'Content-Type': 'application/json',
          ...(locale ? { 'X-Media-Locale': locale } : {}),
        },
        body: '{',
      });
    const zh = await send();
    expect(zh.status).toBe(400);
    expect(await zh.json()).toEqual({ error: '请求内容不是有效的 JSON。' });
    const english = await send('en');
    expect(english.status).toBe(400);
    expect(await english.json()).toEqual({ error: 'Request body is not valid JSON.' });
  });
  it('serves lightweight activity state without exposing configuration or models', async () => {
    const { config, call } = await fixture();
    const empty = await (await call('/api/activity')).json();
    expect(empty).toEqual({
      active_requests: [],
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      task_page: { total: 0, all_total: 0, pollable: 0, status: 'all', offset: 0 },
      tasks: [],
      history: { items: [], total: 0, priced: 0, estimated_usd: 0, offset: 0 },
    });
    const cfg = {
      ...starter('https://example.org/v1', 'one', 'studio', 'none'),
      budget: { daily_usd: 0.05 },
    };
    await writeFile(config, JSON.stringify(cfg));
    const body = await (await call('/api/activity')).json();
    expect(body).not.toHaveProperty('config');
    expect(body).not.toHaveProperty('models');
    expect(body).not.toHaveProperty('root');
    expect(body.usage).toMatchObject({
      daily_used_usd: 0,
      monthly_used_usd: 0,
      daily: expect.any(Array),
    });
    expect(body.usage.daily).toHaveLength(7);
    expect(body).toMatchObject({ active_requests: [], tasks: [] });
    expect(body).not.toHaveProperty('receipts');
  });
  it('accepts a full gallery page of tags and rolls the entire batch back on validation or SQL errors', async () => {
    const { config, root, call, base, token } = await fixture();
    await writeFile(config, JSON.stringify(starter('https://example.org/v1', 'one', 'studio', 'none')));
    const out = join(root, 'art_source/images');
    await mkdir(out, { recursive: true });
    const png = await makePng();
    const names = Array.from(
      { length: 121 },
      (_, i) => `20261230120000-${i.toString(16).padStart(8, '0')}-abc-1.png`,
    );
    await Promise.all(names.map((name) => writeFile(join(out, name), png)));
    const first = await (await call('/api/files?sort=name')).json();
    expect(first.next_offset).toBe(120);
    const ids = first.items.map((item: { asset_id: string }) => item.asset_id) as string[];
    const post = (asset_ids: string[], tags: string[]) =>
      fetch(`${base}/api/tags/batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset_ids, tags }),
      });
    const tagged = async () => (await (await call('/api/files?tag=before')).json()).total;
    expect((await post([...ids, 'extra'], ['before'])).status).toBe(400);
    expect((await post(ids, ['before', 'before'])).status).toBe(200);
    expect(await tagged()).toBe(120);
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    store.db.exec(
      `CREATE TRIGGER fail_second BEFORE DELETE ON asset_tags WHEN OLD.asset='${ids[1]}' BEGIN SELECT RAISE(ABORT,'stop'); END`,
    );
    expect((await post(ids.slice(0, 2), [])).status).toBe(400);
    expect(await tagged()).toBe(120);
    store.db.exec('DROP TRIGGER fail_second');
    await rm(join(out, names[1] as string));
    expect((await post(ids.slice(0, 2), ['changed'])).status).toBe(400);
    expect(await tagged()).toBe(119);
    expect((await (await call('/api/files?tag=changed')).json()).total).toBe(0);
  });
  it('filters, sorts, pages and batch-tags project assets on the server', async () => {
    const { config, root, base, token, call } = await fixture();
    await writeFile(
      config,
      JSON.stringify({
        ...starter('https://example.org/v1', 'one', 'studio', 'none'),
        outputs: { video: 'art_source/images', audio: 'art_source/images' },
      }),
    );
    const out = join(root, 'art_source/images');
    await mkdir(out, { recursive: true });
    const png = await makePng();
    const names = [
      '20261228120000-aaaaaaaa-abc-1.png',
      '20261228130000-bbbbbbbb-def-1.png',
      '20261228140000-cccccccc-aaa-1.wav',
    ] as const;
    await writeFile(join(out, names[0]), png);
    await writeFile(join(out, names[1]), png);
    await writeFile(join(out, names[2]), wav());
    const files = async (query = '') => (await call(`/api/files${query}`)).json();
    const all = await files();
    expect(all).toMatchObject({ total: 3, all_total: 3, next_offset: null, tags: [] });
    expect(all.items.map((item: { name: string }) => item.name).sort()).toEqual([...names].sort());
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: base,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    const idByName = new Map<string, string>(
      all.items.map((item: { name: string; asset_id: string }) => [item.name, item.asset_id]),
    );
    const batch = await post('/api/tags/batch', {
      asset_ids: [idByName.get(names[0]), idByName.get(names[1]), idByName.get(names[0])],
      tags: ['选片', '草稿'],
    });
    expect(batch.status).toBe(200);
    const batchBody = await batch.json();
    expect(batchBody.items).toHaveLength(2);
    expect(batchBody.items[0]).toMatchObject({ tags: ['选片', '草稿'] });
    expect((await post('/api/tags/batch', { asset_ids: [], tags: ['x'] })).status).toBe(400);
    expect(
      (
        await post('/api/tags/batch', {
          asset_ids: [idByName.get(names[0])],
          tags: ['bad\ntag'],
        })
      ).status,
    ).toBe(400);
    const unknown = await post('/api/tags/batch', { asset_ids: ['unknown-asset'], tags: ['x'] });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toBeTruthy();
    const tagged = await files('?tag=%E9%80%89%E7%89%87');
    expect(tagged).toMatchObject({ total: 2, all_total: 3, next_offset: null });
    expect(tagged.tags).toEqual(['草稿', '选片']);
    expect(tagged.items.every((item: { tags: string[] }) => item.tags.includes('选片'))).toBe(true);
    const byQuery = await files('?query=DEF');
    expect(byQuery.items.map((item: { name: string }) => item.name)).toEqual([names[1]]);
    const audio = await files('?kind=audio');
    expect(audio.items.map((item: { name: string }) => item.name)).toEqual([names[2]]);
    const bySize = await files('?sort=largest');
    expect(bySize.items[0].name).toBe(names[2]);
    const byName = await files('?sort=name&limit=2');
    expect(byName).toMatchObject({ total: 3, next_offset: 2 });
    expect(byName.items.map((item: { name: string }) => item.name)).toEqual([names[0], names[1]]);
    const nextPage = await files('?sort=name&offset=2&limit=2');
    expect(nextPage).toMatchObject({ total: 3, next_offset: null });
    expect(nextPage.items.map((item: { name: string }) => item.name)).toEqual([names[2]]);
    const cursor = encodeURIComponent(byName.next_cursor);
    const continued = await files(`?sort=name&offset=3&cursor=${cursor}`);
    expect(continued).toEqual(nextPage);
    for (const bad of [
      '?kind=text',
      '?sort=old',
      '?offset=-1',
      '?limit=1.5',
      '?limit=abc',
      '?cursor=',
      `?cursor=${cursor}`,
      `?sort=name&cursor=${cursor}:extra`,
      `?sort=name&kind=audio&cursor=${cursor}`,
      `?sort=name&query=abc&cursor=${cursor}`,
      `?sort=name&tag=other&cursor=${cursor}`,
      '?sort=name&cursor=name:image:bad:0',
      `?sort=largest&cursor=largest:image:${names[0]}:-1`,
    ]) {
      const response = await call(`/api/files${bad}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: '素材筛选参数无效。' });
    }
  });
});
