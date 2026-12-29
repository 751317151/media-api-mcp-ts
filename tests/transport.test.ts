import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Trace } from '../src/core/trace.js';
import { download, type Network, ProviderClient, publicAddress, type Wire } from '../src/core/transport.js';
import { sandbox, wav } from './support.js';

function wire(status: number, headers: Record<string, string>, chunks: (string | Error)[] = []): Wire {
  return {
    status,
    headers,
    body: (async function* () {
      for (const c of chunks) {
        if (c instanceof Error) throw c;
        yield Buffer.from(c);
      }
    })(),
    close: vi.fn(),
  };
}
function mock(...responses: Wire[]) {
  const resolve = vi.fn(async (_host: string) => ['1.1.1.1']);
  const request = vi.fn<Network['request']>(async () => {
    const w = responses.shift();
    if (!w) throw Error('Unexpected request');
    return w;
  });
  return { resolve, request };
}
const url = 'https://cdn.example.invalid/media?signature=SECRET';
const cancel = () => new AbortController().signal;
const run = async (network: Network, uri = url, limit = 1000) => {
  const { root } = await sandbox();
  const path = join(root, 'stream.part');
  await writeFile(path, '');
  await download(uri, path, limit, new Trace(), cancel(), network);
  return readFile(path, 'utf8');
};

describe('isolated public downloads', () => {
  it.each([
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '10.0.0.1',
    '192.0.2.1',
    '224.0.0.1',
    '169.254.169.254',
    '100.64.2.1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
    'not-an-ip',
  ])('rejects %s', (addr) => expect(publicAddress(addr)).toBe(false));
  it('pins each checked address, revalidates redirects and has no credentials', async () => {
    const net = mock(
      wire(302, { location: 'https://next.example.org/new' }),
      wire(200, { 'content-length': '4' }, ['okay']),
    );
    expect(await run(net)).toBe('okay');
    expect(net.resolve.mock.calls).toEqual([['cdn.example.invalid'], ['next.example.org']]);
    const args = net.request.mock.calls[1];
    expect(args?.[1]).toBe('1.1.1.1');
    expect(JSON.stringify(args?.[2])).not.toMatch(/cookie|authorization/i);
    expect(publicAddress('2606:4700:4700::1111')).toBe(true);
  });
  it('rejects mixed private DNS results, unsafe redirects, excessive redirects and non-https links', async () => {
    const net = mock(wire(301, { location: 'https://private.test' }));
    net.resolve.mockResolvedValueOnce(['1.1.1.1']).mockResolvedValueOnce(['8.8.8.8', '192.168.1.2']);
    await expect(run(net)).rejects.toThrow(/public/);
    expect(net.request).toHaveBeenCalledTimes(1);
    for (const uri of ['http://x.test', 'https://secret@x.test', 'https://x.test:444', 'file:///a', 'bad'])
      await expect(run(mock(), uri)).rejects.toThrow();
    await expect(
      run(mock(...Array.from({ length: 4 }, () => wire(302, { location: '/new' })))),
    ).rejects.toThrow(/redirect/i);
  });
  it('resumes with overlap validation, If-Range and identity encoding', async () => {
    const prefix = 'a'.repeat(140);
    const net = mock(
      wire(200, { 'content-length': '144', etag: 'tag' }, [prefix, Error('interrupt')]),
      wire(206, { 'content-range': 'bytes 12-143/144', 'content-length': '132', etag: 'tag' }, [
        'a'.repeat(70),
        `${'a'.repeat(58)}ABCD`,
      ]),
    );
    expect(await run(net)).toBe(`${prefix}ABCD`);
    expect(net.request.mock.calls[1]?.[2]).toMatchObject({
      Range: 'bytes=12-',
      'If-Range': 'tag',
      'Accept-Encoding': 'identity',
    });
  });
  it('backs off transient HTTP failures without losing Range state or retrying permanent failures', async () => {
    const throttled = wire(429, { 'retry-after': '0' });
    const net = mock(
      wire(200, { 'content-length': '8' }, ['abcd']),
      throttled,
      wire(206, { 'content-range': 'bytes 0-7/8' }, ['abcdefgh']),
    );
    expect(await run(net)).toBe('abcdefgh');
    expect(throttled.close).toHaveBeenCalledTimes(1);
    expect(net.request.mock.calls[2]?.[2].Range).toBe('bytes=0-');
    const blocked = mock(wire(403, {}));
    await expect(run(blocked)).rejects.toThrow(/403/);
    expect(blocked.request).toHaveBeenCalledTimes(1);
    const busy = mock(wire(503, {}), wire(503, {}), wire(503, {}));
    await expect(run(busy)).rejects.toThrow(/503/);
    expect(busy.request).toHaveBeenCalledTimes(3);
  });
  it('handles ignored ranges cleanly', async () => {
    const net = mock(
      wire(200, { 'content-length': '9' }, ['partial']),
      wire(200, { 'content-length': '4' }, ['done']),
    );
    expect(await run(net)).toBe('done');
  });
  it('rejects mismatched overlap, version, bad metadata and length violations', async () => {
    for (const response of [
      wire(206, { 'content-range': 'bytes 0-7/8' }, ['bad-data']),
      wire(206, { 'content-range': 'bytes 0-7/8', etag: 'changed' }, ['abcd1234']),
      wire(206, { 'content-range': 'bytes 1-7/8' }),
      wire(206, {}),
    ]) {
      await expect(
        run(mock(wire(200, { 'content-length': '8', etag: 'old' }, ['abcd']), response)),
      ).rejects.toThrow(/range|overlap|version/i);
    }
    for (const bad of [
      wire(200, { 'content-length': '50000' }),
      wire(200, { 'content-length': 'a' }),
      wire(206, {}),
      wire(200, {}, ['abcde']),
      wire(200, { 'content-length': '2' }, ['abc']),
      wire(404, {}),
    ])
      await expect(run(mock(bad), url, 4)).rejects.toThrow();
  });
  it('stops stalled downloads without echoing URLs', async () => {
    const net = mock(...Array.from({ length: 3 }, () => wire(200, {}, [Error('SECRET')])));
    await expect(run(net)).rejects.toThrow(/stalled/i);
    expect(net.request).toHaveBeenCalledTimes(3);
  });
});
describe('provider', () => {
  afterEach(() => vi.restoreAllMocks());
  it('reuses one client without cookies, streams raw audio, never follows redirects', async () => {
    const { root } = await sandbox();
    const seen: string[] = [];
    const sockets = new Set();
    const server = createServer((req, res) => {
      sockets.add(req.socket);
      seen.push(`${req.method} ${req.url} ${String(req.headers.cookie)}`);
      res.setHeader('Set-Cookie', 's=SECRET');
      if (req.url === '/audio') {
        res.setHeader('Content-Type', 'audio/wav');
        res.end(wav());
        return;
      }
      if (req.url === '/bad') {
        res.writeHead(302, { location: '/job' });
        res.end('SECRET');
        return;
      }
      if (req.url === '/invalid') {
        res.end('SECRET');
        return;
      }
      if (req.url === '/empty') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('no port');
    const base = `http://127.0.0.1:${addr.port}`;
    const trace = new Trace();
    const client = new ProviderClient(trace, cancel());
    const call = (path: string, method: 'GET' | 'DELETE' | 'POST' = 'GET', limit = 900) =>
      client.call({
        url: base + path,
        method,
        headers: { Authorization: 'Bearer SECRET' },
        out: root,
        limit,
        kind: 'audio',
        body: method === 'POST' ? { body: Buffer.from('{}'), contentType: 'application/json' } : undefined,
      });
    try {
      expect(await call('/job', 'POST')).toEqual({ json: { ok: true } });
      expect(trace.submitted).toBe(true);
      const audio = await call('/audio');
      expect(audio.file).toBeTruthy();
      expect(await readFile(audio.file ?? '')).toEqual(wav());
      expect(sockets.size).toBe(1);
      expect(seen).toEqual(['POST /job undefined', 'GET /audio undefined']);
      await expect(call('/bad', 'POST')).rejects.toThrow(/HTTP 302/);
      expect(seen.length).toBe(3);
      await expect(call('/invalid')).rejects.toThrow(/JSON/);
      await expect(call('/audio', 'GET', 8)).rejects.toThrow();
      expect(await call('/empty', 'DELETE')).toEqual({ json: {} });
      expect(await readdir(root)).toHaveLength(1);
      expect(JSON.stringify(trace)).not.toContain('SECRET');
    } finally {
      client.close();
      server.closeAllConnections();
      server.close();
    }
  });
});
