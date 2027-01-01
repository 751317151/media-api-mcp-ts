import { locale, tr } from './i18n.js';

const page = location.hash.match(/\/(config|studio|test|settings|library|activity)$/)?.[1];
export const legacyStudio = page === 'studio';
export const initialPage =
  page === 'test'
    ? 'studio'
    : page === 'config' ||
        page === 'studio' ||
        page === 'settings' ||
        page === 'library' ||
        page === 'activity'
      ? page
      : 'overview';
function tokenFromUrl() {
  const t = location.hash.slice(1, page ? -(page.length + 1) : undefined);
  if (/^[A-Za-z0-9_-]{43}$/.test(t)) {
    try {
      sessionStorage.setItem('media-console-token', t);
    } catch {
      // 禁用标签页存储时仅在当前页面使用，仍从地址栏移除令牌。
    }
    history.replaceState(null, '', location.pathname);
    return t;
  }
  try {
    return sessionStorage.getItem('media-console-token') ?? '';
  } catch {
    return '';
  }
}
const token = tokenFromUrl();
export const localRetryDelays = [1000, 2000, 4000, 8000] as const;
// 本地接口默认超时（毫秒）。生成测试等长请求需显式传 timeoutMs: 0 关闭。
export const localRequestTimeout = 20_000;
export class HistoryConfirmation extends Error {
  constructor(
    message: string,
    readonly days: number,
    readonly confirmation: string,
    readonly modified?: string,
  ) {
    super(message);
  }
}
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
    if (
      data.code === 'history_confirmation' &&
      Number.isInteger(data.history_days) &&
      typeof data.confirmation === 'string'
    )
      throw new HistoryConfirmation(data.error, data.history_days, data.confirmation, data.modified);
    // 保留服务端错误码（例如 WebDAV 冲突），供界面提供针对性的重试操作。
    const error = new Error(data.error || tr('请求失败。请检查本地服务和配置。')) as Error & {
      code?: string;
    };
    if (typeof data.code === 'string') error.code = data.code;
    throw error;
  }
  return r;
}
