import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, open, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { loadConfig, type Medium, outputFor } from './core/config.js';
import { IMAGE_LIMIT, MiB, requireThat } from './core/errors.js';
import { outputFolder } from './core/workspace.js';
import { inspectFile, inspectImage } from './media/files.js';
import { mediaName, versionOf } from './media/identity.js';

type ByteRange = { start: number; end: number };
// 解析单个 Range 请求头（bytes=start-end、bytes=start- 或 bytes=-suffix）。
// 未携带 Range 返回 undefined；语法无效或范围超出文件大小时返回 'invalid'，由调用方响应 416。
function parseRange(header: string | undefined, size: number): ByteRange | 'invalid' | undefined {
  if (header === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || size === 0) return 'invalid';
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size)
    return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

const unavailable = '预览不可用，请在项目中打开原文件。';
const maxIdleSeconds = 15 * 60;
const maxPreviews = 32;
const cookieName = 'media-preview';
type Media = { file: string; kind: 'audio' | 'video'; name: string; version: string; mime: string };
type Grant = Media & { secret: Buffer; expires: number; clients: Set<ServerResponse> };

function rangeHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  size: number,
  mime: string,
  playback = false,
) {
  const range = parseRange(req.headers.range, size);
  res.setHeader('Accept-Ranges', 'bytes');
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    res.end();
    return false;
  }
  res.setHeader('Content-Type', mime);
  if (!range) {
    res.setHeader('Content-Length', size);
    return { start: 0, end: size - 1 };
  }
  // 原生播放器常请求从当前位置到文件末尾，分段返回以免打开预览就读完整个文件。
  if (playback && req.headers.range?.trim().endsWith('-'))
    range.end = Math.min(range.end, range.start + MiB - 1);
  res.statusCode = 206;
  res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  res.setHeader('Content-Length', range.end - range.start + 1);
  return range;
}

// 从核对过版本的同一文件句柄读取。关闭对话框或断开连接时停止磁盘读取。
async function streamMedia(req: IncomingMessage, res: ServerResponse, media: Media, grant?: Grant) {
  const handle = await open(media.file, 'r');
  let streaming = false;
  try {
    const stat = await handle.stat();
    requireThat(stat.isFile() && versionOf(stat) === media.version, unavailable);
    if (res.destroyed) return;
    if (grant) requireThat(grant.expires > Date.now(), unavailable);
    const range = rangeHeaders(req, res, stat.size, media.mime, !!grant);
    if (!range) return;
    const stream = handle.createReadStream(range);
    streaming = true;
    grant?.clients.add(res);
    res.once('close', () => {
      grant?.clients.delete(res);
      stream.destroy();
    });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } finally {
    if (!streaming) await handle.close();
  }
}

function cookie(res: ServerResponse, route: string, secret?: Buffer) {
  res.setHeader(
    'Set-Cookie',
    `${cookieName}=${secret?.toString() ?? ''}; Path=${route}; Max-Age=${secret ? maxIdleSeconds : 0}; HttpOnly; SameSite=Strict`,
  );
}

// 每个控制台实例独立保存少量短期播放授权。地址只标识会话，读取还需对应路径的 Cookie。
export function createPreviews(root: string, config: string) {
  const grants = new Map<string, Grant>();
  function drop(route: string) {
    const grant = grants.get(route);
    if (!grant) return;
    grants.delete(route);
    grant.expires = 0;
    for (const client of grant.clients) client.destroy();
  }
  function revoke(res: ServerResponse, route: string) {
    drop(route);
    cookie(res, route);
    res.writeHead(204).end();
  }
  async function locate(kind: Medium, name: string) {
    const cfg = await loadConfig(config);
    requireThat(mediaName(name, kind, cfg), unavailable);
    const out = await outputFolder(root, outputFor(cfg, kind), false);
    const file = join(out, name);
    const st = await lstat(file);
    requireThat(st.isFile() && st.size <= 96 * MiB, unavailable);
    return { file, st };
  }
  async function play(req: IncomingMessage, res: ServerResponse, route: string) {
    const grant = grants.get(route);
    const value = req.headers.cookie
      ?.split(';')
      .map((item) => item.trim())
      .find((item) => item.startsWith(`${cookieName}=`));
    const given = Buffer.from(value?.slice(cookieName.length + 1) ?? '');
    const site = req.headers['sec-fetch-site'];
    if (grant && grant.expires <= Date.now()) drop(route);
    if (
      !grant?.expires ||
      (site && site !== 'same-origin') ||
      given.length !== grant.secret.length ||
      !timingSafeEqual(given, grant.secret)
    ) {
      res.writeHead(401).end();
      return;
    }
    const { file, st } = await locate(grant.kind, grant.name);
    requireThat(
      file === grant.file && versionOf(st) === grant.version && grant.expires > Date.now(),
      unavailable,
    );
    grant.expires = Date.now() + maxIdleSeconds * 1000;
    cookie(res, route, grant.secret);
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    await streamMedia(req, res, grant, grant);
  }
  async function preview(
    req: IncomingMessage,
    res: ServerResponse,
    kind: Medium,
    name: string,
    view?: string | null,
  ) {
    const { file, st } = await locate(kind, name);
    if (kind === 'image') {
      requireThat(st.size <= IMAGE_LIMIT, '图片超过 24 MiB，无法预览。');
      const original = await readFile(file);
      const thumb = view === 'thumbnail';
      const full = view === 'full';
      const info = await inspectImage(original, thumb ? 'thumbnail' : !full);
      requireThat(full || info.preview, unavailable);
      const bytes = full ? original : Buffer.from(info.preview ?? '', 'base64');
      const mime = full ? info.mime : thumb ? 'image/webp' : 'image/jpeg';
      if (!thumb) res.setHeader('X-Image-Revision', createHash('sha256').update(original).digest('hex'));
      if (thumb) {
        res.setHeader('X-Image-Width', String(info.width));
        res.setHeader('X-Image-Height', String(info.height));
      }
      const range = rangeHeaders(req, res, bytes.length, mime);
      if (range) res.end(bytes.subarray(range.start, range.end + 1));
      return;
    }
    const { mime } = await inspectFile(file, kind, false);
    const media = { kind, name, file, mime, version: versionOf(st) } as const;
    if (req.method === 'GET') return streamMedia(req, res, media);
    if (res.destroyed) return;
    const now = Date.now();
    for (const [key, value] of grants) if (value.expires <= now) drop(key);
    const oldest = grants.keys().next().value;
    if (grants.size >= maxPreviews && oldest) drop(oldest);
    const route = `/api/play/${randomBytes(16).toString('hex')}`;
    const secret = Buffer.from(randomBytes(32).toString('base64url'));
    grants.set(route, { ...media, secret, expires: now + maxIdleSeconds * 1000, clients: new Set() });
    cookie(res, route, secret);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ url: route }));
  }
  return { play, preview, revoke };
}
