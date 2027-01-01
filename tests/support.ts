import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { onTestFinished } from 'vitest';
import { listenLoopback } from '../src/core/loopback.js';
export async function sandbox() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'media-mcp-test-')));
  const root = join(base, 'space 项目');
  const other = join(base, 'other');
  const config = join(base, 'settings', 'config.json');
  await Promise.all([root, other, join(base, 'settings')].map((folder) => mkdir(folder)));
  onTestFinished(() => rm(base, { recursive: true, force: true, maxRetries: 4 }));
  return { base, root, other, config };
}
export function makePng(width = 9) {
  return sharp({ create: { width, height: 8, channels: 3, background: '#8152df' } })
    .png()
    .toBuffer();
}
export function wav() {
  const buffer = Buffer.alloc(844);
  buffer.write('RIFF');
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(800, 40);
  return buffer;
}

// 本地模拟 WebDAV 服务器：支持条件请求、ETag、HEAD 回退、认证和重定向场景。
export async function davServer(
  options: {
    path?: string;
    text?: string;
    auth?: string;
    headStatus?: number;
    getStatus?: number;
    headAfterPut?: number;
    beforeHead?: () => Promise<void>;
    beforeGet?: () => Promise<void>;
    beforePut?: () => Promise<void>;
    getBytes?: Buffer;
    headModified?: string;
    getModified?: string;
    chunked?: boolean;
    noEtag?: boolean;
    redirect?: boolean;
  } = {},
) {
  const path = options.path ?? 'config.json';
  const state = {
    text: options.text ?? null,
    etag: options.text ? '"v1"' : null,
    version: options.text ? 1 : 0,
    puts: [] as { ifMatch?: string; ifNoneMatch?: string; body: string }[],
    requests: [] as string[],
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    state.requests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    if (options.redirect) {
      res.writeHead(302, { Location: 'https://other.test/config.json' });
      res.end();
      return;
    }
    if (options.auth && req.headers.authorization !== options.auth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dav"' });
      res.end();
      return;
    }
    if (req.url !== `/${path}`) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === 'HEAD') {
      await options.beforeHead?.();
      const headStatus = state.puts.length
        ? (options.headAfterPut ?? options.headStatus)
        : options.headStatus;
      if (headStatus) {
        res.writeHead(headStatus);
        res.end();
        return;
      }
      if (state.text === null) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...(options.noEtag ? {} : { etag: state.etag ?? '' }),
        ...(options.headModified ? { 'last-modified': options.headModified } : {}),
        'content-length': String(Buffer.byteLength(state.text)),
      });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      await options.beforeGet?.();
      if (options.getBytes) {
        res.end(options.getBytes);
        return;
      }
      if (options.getStatus) {
        res.writeHead(options.getStatus);
        res.end();
        return;
      }
      if (state.text === null) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...(options.noEtag ? {} : { etag: state.etag ?? '' }),
        ...(options.getModified ? { 'last-modified': options.getModified } : {}),
        ...(options.chunked ? {} : { 'content-length': String(Buffer.byteLength(state.text)) }),
      });
      if (options.chunked) res.write('');
      res.end(state.text);
      return;
    }
    if (req.method === 'PUT') {
      await options.beforePut?.();
      const ifMatch = req.headers['if-match'] as string | undefined;
      const ifNoneMatch = req.headers['if-none-match'] as string | undefined;
      if (ifNoneMatch === '*' && state.text !== null) {
        res.writeHead(412);
        res.end();
        return;
      }
      if (ifMatch && (ifMatch === '*' ? state.text === null : ifMatch !== state.etag)) {
        res.writeHead(412);
        res.end();
        return;
      }
      state.version++;
      state.text = body;
      state.etag = `"v${state.version}"`;
      state.puts.push({ ifMatch, ifNoneMatch, body });
      res.writeHead(201, options.noEtag ? {} : { etag: state.etag });
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  const port = await listenLoopback(server);
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}`, state, server };
}

// 返回一个已关闭的本机地址，用于测试无法连接的分支。
export async function closedUrl() {
  const server = createServer();
  const port = await listenLoopback(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
