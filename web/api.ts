import { locale, tr } from './i18n.js';

const page = location.hash.match(/\/(config|studio|test)$/)?.[1];
export const legacyStudio = page === 'studio';
export const initialPage =
  page === 'test' ? 'studio' : page === 'config' || page === 'studio' ? page : 'overview';
function tokenFromUrl() {
  const t = location.hash.slice(1, page ? -(page.length + 1) : undefined);
  if (/^[A-Za-z0-9_-]{43}$/.test(t)) {
    sessionStorage.setItem('media-console-token', t);
    history.replaceState(null, '', location.pathname);
    return t;
  }
  return sessionStorage.getItem('media-console-token') ?? '';
}
const token = tokenFromUrl();
export const localRetryDelays = [1000, 2000, 4000, 8000] as const;
// 本地接口默认超时（毫秒）。生成测试等长请求需显式传 timeoutMs: 0 关闭。
export const localRequestTimeout = 20_000;
export async function request(path: string, options: RequestInit & { timeoutMs?: number } = {}) {
  const { timeoutMs = localRequestTimeout, ...init } = options;
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal =
    init.signal && timeout ? AbortSignal.any([init.signal, timeout]) : (init.signal ?? timeout);
  let r: Response;
  try {
    r = await fetch(path, {
      ...init,
      signal: signal ?? undefined,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Media-Locale': locale(),
        ...init.headers,
      },
    });
  } catch (e) {
    if ((e as Error)?.name === 'TimeoutError')
      throw new Error(tr('本地服务响应超时，请稍后重试或查看终端输出。'));
    throw e;
  }
  if (!r.ok) {
    if (r.status === 401) throw new Error(tr('请从终端复制并打开完整的控制台链接。'));
    const data = await r.json().catch(() => ({}));
    // 保留服务端错误码（例如 WebDAV 冲突），供界面提供针对性的重试操作。
    const error = new Error(data.error || tr('请求失败。请检查本地服务和配置。')) as Error & {
      code?: string;
    };
    if (typeof data.code === 'string') error.code = data.code;
    throw error;
  }
  return r;
}
