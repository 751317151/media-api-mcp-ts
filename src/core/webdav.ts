import { readFile, writeFile } from 'node:fs/promises';
import { fail, requireThat } from './errors.js';
import { localize } from './locale.js';

// WebDAV 远端配置存储：只使用环境变量中的地址与凭据，不把密码写入配置文件或返回给浏览器。
export type WebDavSettings = {
  url: string;
  path: string;
  user?: string;
  password?: string;
};

export type WebDavRemote = {
  exists: boolean;
  etag: string | null;
  modified: string | null;
  bytes: number | null;
};

export type WebDavSync = {
  etag?: string | null;
  url?: string;
  path?: string;
};

const defaultPath = 'media-api-mcp-ts-config.json';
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

// 读取 WebDAV 环境变量；未配置地址时返回 undefined，其余配置错误直接抛出中文提示。
export function webdavSettings(env: NodeJS.ProcessEnv = process.env): WebDavSettings | undefined {
  const raw = env.MEDIA_API_WEBDAV_URL?.trim();
  if (!raw) return undefined;
  const url = validUrl(raw);
  const user = env.MEDIA_API_WEBDAV_USER;
  const password = env.MEDIA_API_WEBDAV_PASSWORD;
  requireThat(
    (user === undefined) === (password === undefined),
    '请同时设置 MEDIA_API_WEBDAV_USER 和 MEDIA_API_WEBDAV_PASSWORD。',
  );
  return {
    url: `${url.origin}${url.pathname.replace(/\/+$/g, '')}`,
    path: validPath(env.MEDIA_API_WEBDAV_PATH),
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
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    fail('无法连接 WebDAV 服务。');
  }
  requireThat(response.status < 300 || response.status >= 400, 'WebDAV 请求被重定向，已拒绝。');
  return response;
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
  const length = Number(response.headers.get('content-length'));
  return {
    exists: true,
    etag: response.headers.get('etag'),
    modified: response.headers.get('last-modified'),
    bytes: Number.isFinite(length) && length >= 0 ? length : null,
  };
}

// 读取远端配置文本与 ETag。
export async function webdavGet(settings: WebDavSettings) {
  const response = await request(settings, 'GET');
  if (response.status === 404) fail('WebDAV 上还没有配置文件。');
  if (!response.ok) failure(response.status);
  return { text: await response.text(), etag: response.headers.get('etag') };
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
  return { etag: response.headers.get('etag') };
}

function syncPath(configPath: string) {
  return `${configPath}.webdav.json`;
}

// 记录最近一次成功同步的远端 ETag，用于发现其他设备对远端配置的修改。
export async function readWebDavSync(configPath: string): Promise<WebDavSync | undefined> {
  try {
    const raw = JSON.parse(await readFile(syncPath(configPath), 'utf8'));
    if (!raw || typeof raw !== 'object') return undefined;
    return {
      etag: typeof raw.etag === 'string' ? raw.etag : null,
      url: typeof raw.url === 'string' ? raw.url : undefined,
      path: typeof raw.path === 'string' ? raw.path : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function writeWebDavSync(configPath: string, sync: WebDavSync) {
  await writeFile(syncPath(configPath), `${JSON.stringify(sync, null, 2)}\n`, { mode: 0o600 });
}
