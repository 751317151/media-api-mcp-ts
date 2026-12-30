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
export async function request(path: string, options: RequestInit = {}) {
  const r = await fetch(path, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
  });
  if (!r.ok) {
    if (r.status === 401) throw new Error('请从终端复制并打开完整的控制台链接。');
    const data = await r.json().catch(() => ({}));
    throw new Error(data.error || '请求失败。请检查本地服务和配置。');
  }
  return r;
}
