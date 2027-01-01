import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { CONFIG_LIMIT } from './config.js';
import { fail, requireThat } from './errors.js';
import { localize } from './locale.js';
import { encryptedFile, type SyncVault } from './webdav-secrets.js';
import { discard } from './workspace.js';

// 凭据仅用于本次远端请求，不属于同步的媒体配置。
export type WebDavSettings = {
  url: string;
  path: string;
  user?: string;
  password?: string;
  connection?: string;
  revision?: string;
  signal?: AbortSignal;
  vault?: SyncVault;
  vaultUnavailable?: boolean;
  environment?: boolean;
};

export type WebDavRemote = {
  exists: boolean;
  etag: string | null;
  modified: string | null;
  bytes: number | null;
};

export type WebDavSync = {
  synced_at?: number;
  last_action?: 'push' | 'pull';
  connection?: string;
  etag?: string | null;
  revision?: string;
  url?: string;
  path?: string;
};

export const defaultPath = 'media-api-mcp-ts-config.json';
const timeoutMs = 15_000;

function validUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('请设置 MEDIA_API_WEBDAV_URL 为 HTTPS 地址（本机回环地址可用 HTTP）。');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  requireThat(
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    'WebDAV 地址不能包含用户名、密码、查询参数或片段；远程地址须使用 HTTPS。',
  );
  return url;
}

function validPath(raw: string | undefined) {
  if (raw === undefined || raw.trim() === '') return defaultPath;
  const path = raw.trim().replace(/^\/+|\/+$/g, '');
  const segments = path.split('/');
  requireThat(
    path.length > 0 &&
      path.length <= 512 &&
      segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..'),
    'WebDAV 路径无效。',
  );
  return path;
}

export function webdavLocation(raw: string, path?: string) {
  const url = validUrl(raw.trim());
  return { url: url.origin + url.pathname.replace(/\/+$/g, ''), path: validPath(path) };
}

// 读取 WebDAV 环境变量；未配置地址时返回 undefined，其余配置错误直接抛出中文提示。
export function webdavSettings(env: NodeJS.ProcessEnv = process.env): WebDavSettings | undefined {
  const raw = env.MEDIA_API_WEBDAV_URL?.trim();
  if (!raw) return undefined;
  const user = env.MEDIA_API_WEBDAV_USER;
  const password = env.MEDIA_API_WEBDAV_PASSWORD;
  requireThat(
    (user === undefined) === (password === undefined),
    '请同时设置 MEDIA_API_WEBDAV_USER 和 MEDIA_API_WEBDAV_PASSWORD。',
  );
  return {
    ...webdavLocation(raw, env.MEDIA_API_WEBDAV_PATH),
    ...(user !== undefined ? { user, password } : {}),
  };
}

export function webdavTarget(settings: WebDavSettings) {
  return `${settings.url}/${settings.path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')}`;
}

async function request(
  settings: WebDavSettings,
  method: string,
  init: { headers?: Record<string, string>; body?: string } = {},
) {
  const headers: Record<string, string> = { ...init.headers };
  if (settings.user !== undefined)
    headers.Authorization = `Basic ${Buffer.from(`${settings.user}:${settings.password ?? ''}`).toString('base64')}`;
  let response: Response;
  try {
    response = await fetch(webdavTarget(settings), {
      method,
      headers,
      body: init.body,
      redirect: 'manual',
      signal: settings.signal
        ? AbortSignal.any([settings.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
  } catch {
    fail('无法连接 WebDAV 服务。');
  }
  if (method !== 'GET' || !response.ok) await response.body?.cancel().catch(() => {});
  requireThat(response.status < 300 || response.status >= 400, 'WebDAV 请求被重定向，已拒绝。');
  return response;
}

// If-Match 只接受可强比较的单个版本。无版本或弱版本不能证明两端一致。
function strongEtag(response: Response) {
  const value = response.headers.get('etag');
  return value && /^"[^"\s]*"$/.test(value) ? value : null;
}

// Date.parse 会将 "0" 等无效的 HTTP 时间解释为某一年的日期。
// 缺失或无效时留空，让预检有机会从 GET 补取。
function modifiedTime(response: Response) {
  const value = response.headers.get('last-modified');
  return value && /\d{2}:\d{2}:\d{2}/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
}

function failure(status: number): never {
  if (status === 401 || status === 403) fail('WebDAV 认证失败，请检查用户名和密码。');
  if (status === 412) fail('WebDAV 上的配置已被其他设备修改，请先拉取核对。', undefined, 'webdav_conflict');
  fail(localize(`WebDAV 请求失败（HTTP ${status}）。`, `WebDAV request failed (HTTP ${status}).`));
}

// 查询远端配置是否存在及其 ETag、修改时间与大小；部分服务不支持 HEAD 时回退到 GET。
export async function webdavInfo(settings: WebDavSettings): Promise<WebDavRemote> {
  let response = await request(settings, 'HEAD');
  if (response.status === 405 || response.status === 501) {
    response = await request(settings, 'GET');
    await response.body?.cancel();
  }
  if (response.status === 404) return { exists: false, etag: null, modified: null, bytes: null };
  if (!response.ok) failure(response.status);
  const length = Number(response.headers.get('content-length') ?? Number.NaN);
  return {
    exists: true,
    etag: strongEtag(response),
    modified: modifiedTime(response),
    bytes: Number.isFinite(length) && length >= 0 ? length : null,
  };
}

// 读取远端配置文本与 ETag。
export async function webdavGet(settings: WebDavSettings, ifMatch?: string | null) {
  const response = await request(settings, 'GET', { headers: ifMatch ? { 'If-Match': ifMatch } : {} });
  if (response.status === 404) fail('WebDAV 上还没有配置文件。');
  if (!response.ok) failure(response.status);
  try {
    if (ifMatch && strongEtag(response) !== ifMatch) failure(412);
    // 加密封装含凭据和 Base64 开销，解密后的媒体配置仍单独限制为 4 MiB。
    const limit = CONFIG_LIMIT * 2;
    const message = '加密同步文件超过 8 MiB。';
    requireThat(Number(response.headers.get('content-length') ?? 0) <= limit, message);
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body)
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        requireThat(size <= limit, message);
        chunks.push(chunk);
      }
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
      if (size > CONFIG_LIMIT && !encryptedFile(text)) fail('配置超过 4 MiB。');
      const modified = modifiedTime(response);
      return { text, etag: strongEtag(response), ...(modified && { modified }) };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      fail('WebDAV 上的配置不是有效的媒体配置。');
    }
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

// 上传配置：远端已存在时用 If-Match 避免并发覆盖，不存在时用 If-None-Match 防止覆盖新建文件。
export async function webdavPut(
  settings: WebDavSettings,
  text: string,
  options: { ifMatch?: string | null; createOnly?: boolean } = {},
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
  if (options.ifMatch) headers['If-Match'] = options.ifMatch;
  else if (options.createOnly) headers['If-None-Match'] = '*';
  const response = await request(settings, 'PUT', { headers, body: text });
  if (response.status === 412) failure(412);
  if (!response.ok) failure(response.status);
  return { etag: strongEtag(response) };
}

function syncPath(configPath: string) {
  return `${configPath}.webdav.json`;
}

// 旧版记录没有本地修订号，需要重新核对后才能作为覆盖依据。
export async function readWebDavSync(configPath: string): Promise<WebDavSync | undefined> {
  try {
    const raw = JSON.parse(await readFile(syncPath(configPath), 'utf8'));
    if (!raw || typeof raw !== 'object') return undefined;
    return {
      synced_at:
        Number.isSafeInteger(raw.synced_at) && raw.synced_at > 0 && raw.synced_at <= 8640000000000000
          ? raw.synced_at
          : undefined,
      last_action: raw.last_action === 'push' || raw.last_action === 'pull' ? raw.last_action : undefined,
      connection: typeof raw.connection === 'string' ? raw.connection : undefined,
      etag: typeof raw.etag === 'string' ? raw.etag : null,
      revision:
        typeof raw.revision === 'string' && /^[a-f0-9]{64}$/.test(raw.revision) ? raw.revision : undefined,
      url: typeof raw.url === 'string' ? raw.url : undefined,
      path: typeof raw.path === 'string' ? raw.path : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function writeWebDavSync(configPath: string, sync: WebDavSync) {
  const path = syncPath(configPath);
  const tmp = `${path}.${randomUUID()}.part`;
  try {
    await writeFile(tmp, `${JSON.stringify(sync, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } finally {
    await discard(tmp);
  }
}
