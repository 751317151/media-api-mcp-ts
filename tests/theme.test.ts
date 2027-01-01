import { afterEach, describe, expect, it, vi } from 'vitest';

// 在 Node 环境中模拟浏览器全局对象后重新加载 web/theme.ts。
async function load(
  options: { saved?: string; dark?: boolean; broken?: boolean; querySelector?: boolean } = {},
) {
  vi.resetModules();
  const store = new Map<string, string>();
  if (options.saved !== undefined) store.set('media-console-theme', options.saved);
  const listeners: (() => void)[] = [];
  const media = {
    matches: options.dark ?? false,
    addEventListener: (_: string, fn: () => void) => listeners.push(fn),
  };
  const doc = {
    documentElement: { dataset: {} as Record<string, string>, style: {} as Record<string, string> },
    querySelector: options.querySelector === false ? undefined : () => ({ setAttribute: vi.fn() }),
  };
  vi.stubGlobal('window', { matchMedia: () => media });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => {
      if (options.broken) throw new Error('blocked');
      return store.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (options.broken) throw new Error('blocked');
      store.set(key, value);
    },
  });
  const mod = await import('../web/theme.js');
  return { ...mod, store, doc, media, listeners };
}

describe('控制台主题选择', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  it('默认跟随系统，并按本地存储或系统配色解析', async () => {
    expect((await load()).themePreference()).toBe('system');
    expect((await load()).resolvedTheme()).toBe('light');
    expect((await load({ dark: true })).resolvedTheme()).toBe('dark');
    expect((await load({ saved: 'dark' })).resolvedTheme()).toBe('dark');
    expect((await load({ saved: 'light', dark: true })).resolvedTheme()).toBe('light');
    expect((await load({ saved: 'invalid' })).themePreference()).toBe('system');
    expect((await load({ broken: true, dark: true })).resolvedTheme()).toBe('dark');
    vi.unstubAllGlobals();
    vi.resetModules();
    expect((await import('../web/theme.js')).resolvedTheme()).toBe('light');
  });
  it('应用主题到根元素、同步主题色并在切换时通知订阅者', async () => {
    const { initTheme, setTheme, subscribe, themeSnapshot, store, doc } = await load();
    const meta = vi.fn();
    const original = doc.querySelector;
    doc.querySelector = () => ({ setAttribute: meta });
    initTheme();
    expect(doc.documentElement.dataset.theme).toBe('light');
    expect(doc.documentElement.style.colorScheme).toBe('light');
    expect(meta).toHaveBeenLastCalledWith('content', '#f6f7fc');
    const calls = vi.fn();
    const stop = subscribe(calls);
    const before = themeSnapshot();
    setTheme('dark');
    expect(store.get('media-console-theme')).toBe('dark');
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(doc.documentElement.style.colorScheme).toBe('dark');
    expect(meta).toHaveBeenLastCalledWith('content', '#0b0e18');
    expect(calls).toHaveBeenCalledTimes(1);
    expect(themeSnapshot()).not.toBe(before);
    setTheme('dark');
    expect(calls).toHaveBeenCalledTimes(1);
    setTheme('light');
    expect(calls).toHaveBeenCalledTimes(2);
    stop();
    setTheme('dark');
    expect(calls).toHaveBeenCalledTimes(2);
    doc.querySelector = original;
    const broken = await load({ broken: true });
    broken.setTheme('dark');
    expect(broken.themePreference()).toBe('dark');
  });
  it('依次在跟随系统、浅色和深色之间切换', async () => {
    const { cycleTheme, themePreference } = await load();
    cycleTheme();
    expect(themePreference()).toBe('light');
    cycleTheme();
    expect(themePreference()).toBe('dark');
    cycleTheme();
    expect(themePreference()).toBe('system');
  });
  it('跟随系统模式响应系统配色变化，显式主题忽略该变化', async () => {
    const { initTheme, setTheme, subscribe, doc, listeners, media } = await load({ dark: false });
    initTheme();
    expect(listeners).toHaveLength(1);
    const calls = vi.fn();
    subscribe(calls);
    const change = listeners[0] as () => void;
    // 模拟系统切换到深色：更新 matchMedia 的返回值后触发 change。
    media.matches = true;
    change();
    expect(calls).toHaveBeenCalledTimes(1);
    expect(doc.documentElement.dataset.theme).toBe('dark');
    setTheme('light');
    media.matches = false;
    change();
    expect(calls).toHaveBeenCalledTimes(2);
    expect(doc.documentElement.dataset.theme).toBe('light');
  });
  it('缺少浏览器能力时安全降级', async () => {
    vi.resetModules();
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', {
      documentElement: { dataset: {}, style: {} },
      querySelector: undefined,
    });
    const mod = await import('../web/theme.js');
    expect(() => mod.initTheme()).not.toThrow();
    expect(mod.resolvedTheme()).toBe('light');
  });
});
