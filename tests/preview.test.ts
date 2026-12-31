import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { consoleServer } from '../src/console.js';
import { starter } from '../src/core/config.js';
import { MiB } from '../src/core/limits.js';
import { sandbox, wav } from './support.js';

async function fixture() {
  const { root, config } = await sandbox();
  const cfg = {
    ...starter('https://example.org/v1', 'one', 'studio', 'none'),
    outputs: { audio: 'media', video: 'media' },
  };
  await writeFile(config, JSON.stringify(cfg));
  const folder = join(root, 'media');
  await mkdir(folder);
  const audio = '20261228123456-12345678-abc-1.wav',
    video = '20261228123456-12345678-abc-2.webm';
  const file = join(folder, audio);
  await writeFile(file, wav());
  await writeFile(join(folder, video), Buffer.from('1a45dfa3000000007765626d0000', 'hex'));
  const { server, url } = await consoleServer(root, 0, config);
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { origin, hash } = new URL(url);
  const token = hash.slice(1);
  const auth = { Authorization: `Bearer ${token}`, Origin: origin };
  const post = (path: string) => fetch(origin + path, { method: 'POST', headers: auth });
  const open = async (kind = 'audio', name = audio) => {
    const res = await post(`/api/preview/${kind}/${name}`);
    expect(res.status).toBe(200);
    const { url: path } = await res.json();
    const header = res.headers.get('set-cookie') ?? '';
    expect(path).toMatch(/^\/api\/play\/[a-f0-9]{32}$/);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Strict');
    expect(header).toContain(`Path=${path};`);
    expect(header).toContain('Max-Age=');
    expect(header + path).not.toContain(token);
    const cookie = header.split(';')[0] as string;
    const get = (range?: string, other: Record<string, string> = {}) =>
      fetch(origin + path, { headers: { Cookie: cookie, ...(range ? { Range: range } : {}), ...other } });
    const close = () => fetch(origin + path, { method: 'DELETE', headers: auth });
    return { url: origin + path, cookie, get, close };
  };
  return { open, cfg, config, video, origin, file, post, audio };
}

describe('local media playback', () => {
  it('rejects the alternate audio path for a shared video WebM', async () => {
    const { post, video } = await fixture();
    expect((await post(`/api/preview/audio/${video}`)).status).toBe(400);
  });
  it('requires a scoped cookie for native ranges, revokes on close and retains normal route authentication', async () => {
    const { open, video, origin, audio } = await fixture();
    const direct = `${origin}/api/preview/audio/${audio}`;
    expect((await fetch(direct, { method: 'POST' })).status).toBe(401);
    const first = await open();
    const second = await open('video', video);
    expect(first.url).not.toBe(second.url);
    expect((await fetch(first.url)).status).toBe(401);
    expect((await first.get('bytes=0-9', { Cookie: second.cookie })).status).toBe(401);
    expect((await first.get('bytes=0-9', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(401);
    expect((await fetch(direct, { headers: { Cookie: first.cookie } })).status).toBe(401);
    expect((await fetch(`${origin}/api/state`, { headers: { Cookie: first.cookie } })).status).toBe(401);
    const chunk = await first.get('bytes=18-23');
    expect(chunk.status).toBe(206);
    expect(chunk.headers.get('content-range')).toBe('bytes 18-23/844');
    expect(chunk.headers.get('content-type')).toBe('audio/wav');
    expect(Buffer.from(await chunk.arrayBuffer())).toEqual(wav().subarray(18, 24));
    expect((await first.get('bytes=844-')).status).toBe(416);
    expect((await first.get('bytes=-4')).headers.get('content-range')).toBe('bytes 840-843/844');
    expect((await fetch(first.url, { method: 'DELETE' })).status).toBe(401);
    const closed = await first.close();
    expect(closed.status).toBe(204);
    expect(closed.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await first.get()).status).toBe(401);
    const clip = await second.get('bytes=4-');
    expect(clip.status).toBe(206);
    expect(clip.headers.get('content-type')).toBe('video/webm');
    expect((await clip.arrayBuffer()).byteLength).toBe(10);
    await second.close();
  });
  it('binds playback to the checked file version, current output folder and expiry', async () => {
    const { open, cfg, config, file, audio, post } = await fixture();
    const first = await open();
    await writeFile(file, Buffer.concat([wav(), Buffer.alloc(5)]));
    expect((await first.get()).status).toBe(400);
    const second = await open();
    await writeFile(config, JSON.stringify({ ...cfg, outputs: { audio: 'changed' } }));
    expect((await second.get()).status).toBe(400);
    await writeFile(config, JSON.stringify(cfg));
    const third = await open();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60000);
    try {
      expect((await third.get()).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
    await writeFile(file, 'broken');
    expect((await post(`/api/preview/audio/${audio}`)).status).toBe(400);
    expect((await post('/api/preview/audio/unpublished.wav')).status).toBe(404);
  });
  it('keeps at most 32 playback grants and renews the idle timeout on a read', async () => {
    const { open } = await fixture();
    const first = await open();
    const second = await open();
    for (let i = 2; i < 32; i++) await open();
    const last = await open();
    expect((await first.get()).status).toBe(401);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 14 * 60_000);
    try {
      const current = await second.get('bytes=0-1');
      expect(current.status).toBe(206);
      expect((await current.arrayBuffer()).byteLength).toBe(2);
      expect(current.headers.get('set-cookie')).toContain('Max-Age=900');
      clock.mockReturnValue(now + 16 * 60_000);
      expect((await last.get()).status).toBe(401);
      expect((await second.get('bytes=2-3')).status).toBe(206);
    } finally {
      clock.mockRestore();
    }
  });
  it('bounds open-ended browser reads and supports jumps near the end', async () => {
    const { open, file } = await fixture();
    const data = Buffer.concat([wav(), Buffer.alloc(4 * MiB)]);
    await writeFile(file, data);
    const stream = await open();
    const start = await stream.get('bytes=0-');
    expect(start.status).toBe(206);
    expect(start.headers.get('content-range')).toBe(`bytes 0-${MiB - 1}/${data.length}`);
    expect((await start.arrayBuffer()).byteLength).toBe(MiB);
    const tail = await stream.get(`bytes=${data.length - 20}-`);
    expect(tail.status).toBe(206);
    expect((await tail.arrayBuffer()).byteLength).toBe(20);
    await stream.close();
  });
});
