export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
const storageKey = 'media-console-theme';
const listeners = new Set<() => void>();
const darkQuery = '(prefers-color-scheme: dark)';

function media(): MediaQueryList | undefined {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
  return window.matchMedia(darkQuery);
}
function detect(): ThemePreference {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === 'system' || saved === 'light' || saved === 'dark') return saved;
  } catch {
    // 隐私模式或存储被禁用时忽略，按跟随系统处理。
  }
  return 'system';
}
let current: ThemePreference = detect();

export function themePreference(): ThemePreference {
  return current;
}
export function resolvedTheme(): ResolvedTheme {
  if (current !== 'system') return current;
  return media()?.matches ? 'dark' : 'light';
}
// 把解析后的主题写到根元素，并同步 color-scheme 与浏览器地址栏颜色。
function apply() {
  if (typeof document === 'undefined') return;
  const resolved = resolvedTheme();
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  const meta =
    typeof document.querySelector === 'function'
      ? document.querySelector('meta[name="theme-color"]')
      : null;
  meta?.setAttribute('content', resolved === 'dark' ? '#0e1615' : '#e9f2f1');
}
export function setTheme(next: ThemePreference) {
  if (next === current) return;
  current = next;
  try {
    localStorage.setItem(storageKey, next);
  } catch {
    // 存储不可用时仅本次会话生效。
  }
  apply();
  for (const listener of listeners) listener();
}
// 依次在跟随系统、浅色、深色之间切换。
export function cycleTheme() {
  setTheme(current === 'system' ? 'light' : current === 'light' ? 'dark' : 'system');
}
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
// 供 useSyncExternalStore 使用的稳定快照：偏好或实际配色变化时返回不同字符串。
export function themeSnapshot() {
  return `${current}:${resolvedTheme()}`;
}
// 启动时应用主题，并在跟随系统模式下响应系统配色变化。
export function initTheme() {
  apply();
  media()?.addEventListener?.('change', () => {
    if (current !== 'system') return;
    apply();
    for (const listener of listeners) listener();
  });
}
