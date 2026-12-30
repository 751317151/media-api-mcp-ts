import { writeFile } from 'node:fs/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseConfig, resolveModel } from '../src/core/config.js';
import { Trace } from '../src/core/trace.js';
import { recordFor, Session } from '../src/tasks/session.js';
import { TaskStore } from '../src/tasks/store.js';
import { finishRun, submissionStatus } from '../src/tasks/submissions.js';
import { sandbox } from './support.js';

const settings = {
  version: 2,
  default: 'demo',
  history_days: 30,
  profiles: {
    demo: {
      base_url: 'https://example.org',
      auth: { type: 'none' },
      model: 'demo',
      audio: { generate: { path: 'audio' } },
    },
  },
};
const cfg = parseConfig(settings);
const target = resolveModel(cfg, 'audio', { profile: 'demo' });
const file = {
  asset_id: 'mock',
  bytes: 20,
  path: 'out.wav',
  relative_path: 'out.wav',
  mime: 'audio/wav',
  extension: 'wav',
};
const requestId = 'test-long-request';

async function pending(guard = true) {
  const { root, config } = await sandbox();
  const save = (history_days: number) => writeFile(config, JSON.stringify({ ...settings, history_days }));
  await save(30);
  const trace = new Trace();
  const session = new Session(config, root, trace, 30);
  onTestFinished(() => session.close());
  if (guard) session.reserve(requestId, 'digest', 1, 180);
  session.stage('waiting');
  trace.submitted = true;
  const store = new TaskStore(config);
  onTestFinished(() => store.close());
  const lookup = () => submissionStatus(config, root, cfg, requestId);
  return { store, session, root, save, lookup, config };
}

describe('request recovery boundaries', () => {
  it('preserves unguarded receipts created after clearing and records only new work', async () => {
    vi.stubEnv('MEDIA_API_TASK_KEY', Buffer.alloc(32, 7).toString('base64'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { session, store, root, config, save } = await pending(false);
    await session.log(target, 1, []);
    expect(store.history(root, 10).total).toBe(1);
    await save(0);
    store.sweep(0);
    const receipt = await session.track(recordFor(target, root, 1, 'poll', 'job', session.history), 3600);
    expect(receipt).toBeDefined();
    session.close();
    await save(30);
    const next = new Session(config, root, new Trace(), 30);
    onTestFinished(() => next.close());
    const recovered = await next.take(receipt?.code ?? '');
    if (!recovered) throw new Error('Expected an immediately available receipt');
    next.beginRecovery(recovered);
    expect(recovered.entry.value).toBe('job');
    next.retire(recovered);
    next.close();
    expect(store.history(root, 10).total).toBe(0);
    const fresh = new Session(config, root, new Trace(), 30);
    onTestFinished(() => fresh.close());
    await fresh.log(target, 1, []);
    await fresh.published(file, 1, 0, 'new');
    expect(store.history(root, 10).total).toBe(1);
    expect(store.db.prepare('SELECT version FROM file_versions').all()).toEqual([{ version: 'new' }]);
  });
  it('honors a clear before request reservation', async () => {
    const { session, store, lookup } = await pending(false);
    store.sweep(0);
    session.reserve(requestId, 'digest', 1, 180);
    await session.log(target, 1, []);
    await session.published(file, 1, 0, 'old');
    session.close();
    expect(store.db.prepare('SELECT * FROM request_files').all()).toEqual([]);
    expect(await lookup()).toMatchObject({ phase: 'completed', saved: 1 });
  });
  it.each([true, false])(
    'does not recreate cleared history after re-enabling, guarded=%s',
    async (guard) => {
      const { store, session, root, save } = await pending(guard);
      await save(0);
      store.sweep(0);
      await save(30);
      await session.log(target, 1, []);
      await session.published(file, 1, 0, 'version');
      expect(store.history(root, 10).total).toBe(0);
      expect(store.db.prepare('SELECT * FROM request_files').all()).toEqual([]);
      if (guard) expect(store.reserve(root, requestId, 'digest').conflict).toBe(false);
    },
  );
  it('honors an external opt-out before the POST returns even without a second session', async () => {
    const { session, store, save, root } = await pending();
    await save(0);
    await session.log(target, 1, []);
    await session.published(file, 1, 0, 'version');
    expect(store.history(root, 10).total).toBe(0);
    expect(store.db.prepare('SELECT * FROM request_files').all()).toEqual([]);
  });
  it('does not restore output links after history was cleared during delivery', async () => {
    const { session, store, save, lookup } = await pending();
    await session.log(target, 1, []);
    await save(0);
    store.sweep(0);
    await save(30);
    await session.published(file, 1, 0, 'version');
    session.close();
    expect(store.db.prepare('SELECT * FROM request_files').all()).toEqual([]);
    expect(await lookup()).toMatchObject({ phase: 'completed', saved: 1, assets: [] });
  });
  it('records cancellation and freezes elapsed time only after the original owner exits', async () => {
    const { store, lookup } = await pending();
    const run = String(store.db.prepare('SELECT id FROM request_runs').get()?.id);
    const trace = new Trace();
    trace.status = 'cancelled';
    finishRun(store, run, trace, false);
    expect(await lookup()).toMatchObject({ phase: 'waiting' });
    store.db.prepare('UPDATE request_runs SET pid=?').run(2147483647);
    finishRun(store, run, trace, false);
    const status = await lookup();
    expect(status).toMatchObject({ phase: 'cancelled' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3000);
    try {
      expect(await lookup()).toEqual(status);
    } finally {
      clock.mockRestore();
    }
  });
});
