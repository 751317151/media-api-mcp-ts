import { readdir, readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Conflict, restore, revision, update } from '../src/console-state.js';
import { starter } from '../src/core/config.js';
import { TaskStore } from '../src/tasks/store.js';
import { sandbox } from './support.js';

const hooks = vi.hoisted(() => ({
  staged: vi.fn<() => Promise<void>>(),
  swapped: vi.fn<() => Promise<void>>(),
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      await fs.writeFile(...args);
      if (String(args[0]).endsWith('.part')) await hooks.staged();
    },
    async rename(...args: Parameters<typeof fs.rename>) {
      await fs.rename(...args);
      if (String(args[0]).endsWith('.part.bak')) await hooks.swapped();
    },
  };
});

function request(body: unknown) {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: { 'content-type': 'application/json' },
  }) as IncomingMessage;
}
afterEach(() => {
  vi.resetAllMocks();
});

describe('configuration replacement under the write lock', () => {
  const cfg = starter('https://example.org/v1', 'one', 'studio', 'none');
  const local = JSON.stringify(cfg);
  const backup = JSON.stringify({ ...cfg, history_days: 0 });
  const external = JSON.stringify({ ...cfg, history_days: 98 });
  it.each(['backup', 'current', 'after-backup-swap'])(
    'keeps the original copies and history on an external %s edit',
    async (step) => {
      const { root, config } = await sandbox();
      const path = `${config}.bak`;
      await writeFile(config, local);
      await writeFile(path, backup);
      const store = new TaskStore(config);
      onTestFinished(() => store.close());
      store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
      const hook = step === 'after-backup-swap' ? hooks.swapped : hooks.staged;
      hook.mockImplementationOnce(async () => {
        expect(await readFile(`${config}.lock`, 'utf8')).toBe(String(process.pid));
        await writeFile(step === 'backup' ? path : config, external);
      });
      await expect(
        restore(
          request({ revision: revision(local), backup_revision: revision(backup), confirm_history: true }),
          config,
        ),
      ).rejects.toBeInstanceOf(Conflict);
      expect(hook).toHaveBeenCalledOnce();
      expect(await readFile(config, 'utf8')).toBe(step === 'backup' ? local : external);
      expect(await readFile(path, 'utf8')).toBe(step === 'backup' ? external : backup);
      expect(store.history(root, 10).total).toBe(1);
      expect((await readdir(dirname(config))).filter((file) => /[.](part|lock)/.test(file))).toEqual([]);
    },
  );
  it('preserves a valid previous backup when a new configuration is created after removal', async () => {
    const { config } = await sandbox();
    await writeFile(`${config}.bak`, backup);
    await update(request({ revision: revision(''), config: cfg }), config);
    expect(await readFile(`${config}.bak`, 'utf8')).toBe(backup);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(cfg);
  });
  it.each([true, false])(
    'rolls back a staged save after a concurrent change with prior backup=%s',
    async (hasBackup) => {
      const { config } = await sandbox();
      await writeFile(config, local);
      const path = `${config}.bak`;
      if (hasBackup) await writeFile(path, backup);
      hooks.swapped.mockImplementationOnce(() => writeFile(config, external));
      await expect(
        update(request({ revision: revision(local), config: cfg }), config),
      ).rejects.toBeInstanceOf(Conflict);
      if (hasBackup) expect(await readFile(path, 'utf8')).toBe(backup);
      else await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(config, 'utf8')).toBe(external);
    },
  );
  it('keeps an external replacement of the freshly swapped backup and stops cleanup', async () => {
    const { config, root } = await sandbox();
    const path = `${config}.bak`;
    await writeFile(config, local);
    await writeFile(path, backup);
    const store = new TaskStore(config);
    onTestFinished(() => store.close());
    store.record(root, { profile: 'studio', action: 'image', count: 1, status: 'completed' }, 30);
    hooks.swapped.mockImplementationOnce(() => writeFile(path, external));
    await expect(
      restore(
        request({ revision: revision(local), backup_revision: revision(backup), confirm_history: true }),
        config,
      ),
    ).rejects.toBeInstanceOf(Conflict);
    expect(await readFile(path, 'utf8')).toBe(external);
    expect(await readFile(config, 'utf8')).toBe(local);
    expect(store.history(root, 10).total).toBe(1);
  });
  it('does not overwrite a different backup created while a regular save is staged', async () => {
    const { config } = await sandbox();
    await writeFile(config, local);
    hooks.staged.mockImplementationOnce(() => writeFile(`${config}.bak`, external));
    await expect(
      update(request({ revision: revision(local), config: { ...cfg, history_days: 7 } }), config),
    ).rejects.toBeInstanceOf(Conflict);
    expect(await readFile(`${config}.bak`, 'utf8')).toBe(external);
    expect(await readFile(config, 'utf8')).toBe(local);
  });
});
