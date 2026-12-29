import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { consoleServer } from '../src/console.js';
import { starter } from '../src/core/config.js';
import { makePng, sandbox } from './support.js';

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
  const call = (path: string, body?: unknown) =>
    fetch(base + path, {
      method: body ? 'PUT' : 'GET',
      headers: { Authorization: `Bearer ${token}`, Origin: base, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  return { ...paths, call, base, token };
}
describe('local operator console', () => {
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
  it('lists only published media in the selected workspace and previews an image', async () => {
    const { config, root, call } = await fixture();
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
    expect((await call('/api/preview/image/other.png')).status).toBe(404);
  });
});
