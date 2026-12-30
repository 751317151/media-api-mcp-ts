import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentLocale, localeFrom, localize, runWithLocale, translate } from '../src/core/locale.js';
import { en } from '../web/locale-en.js';

const webDir = join(import.meta.dirname, '..', 'web');

// 收集前端源码中所有 tr('...') 的中文原文键。
function usedKeys() {
  const keys = new Set<string>();
  for (const file of readdirSync(webDir)) {
    if (!/\.tsx?$/.test(file) || file === 'locale-en.ts' || file === 'i18n.ts') continue;
    const source = readFileSync(join(webDir, file), 'utf8');
    for (const match of source.matchAll(/\btr\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g)) {
      if (match[2]) keys.add(match[2].replace(/\\(.)/g, '$1'));
    }
  }
  return keys;
}

const placeholders = (text: string) => (text.match(/\{\}/g) ?? []).length;

describe('界面国际化词典', () => {
  it('英文词典覆盖全部界面文案，且占位符数量一致', () => {
    const keys = usedKeys();
    expect(keys.size).toBeGreaterThan(300);
    const missing = [...keys].filter((key) => !Object.hasOwn(en, key));
    expect(missing).toEqual([]);
    for (const key of keys) {
      const value = en[key] ?? '';
      expect(placeholders(value), key).toBe(placeholders(key));
      expect(value, key).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
  it('英文词典不包含未使用的多余条目', () => {
    const keys = usedKeys();
    expect(Object.keys(en).filter((key) => !keys.has(key))).toEqual([]);
  });
});

describe('服务端语言上下文', () => {
  it('默认为中文，英文上下文按表翻译并保留未知文案', () => {
    expect(localeFrom(undefined)).toBe('zh');
    expect(localeFrom('zh')).toBe('zh');
    expect(localeFrom('en')).toBe('en');
    expect(localeFrom(['en'])).toBe('zh');
    expect(currentLocale()).toBe('zh');
    expect(translate('素材 ID 无效。')).toBe('素材 ID 无效。');
    expect(localize('中文', 'English')).toBe('中文');
    const result = runWithLocale('en', () => {
      expect(currentLocale()).toBe('en');
      expect(translate('素材 ID 无效。')).toBe('Invalid asset ID.');
      expect(translate('未收录的文案')).toBe('未收录的文案');
      expect(localize('中文', 'English')).toBe('English');
      return 'done';
    });
    expect(result).toBe('done');
    expect(currentLocale()).toBe('zh');
  });
});

describe('前端界面语言选择与翻译', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  // 在 Node 环境中模拟浏览器全局对象后重新加载 web/i18n.ts。
  async function load(
    options: { search?: string; saved?: string; language?: string; broken?: boolean } = {},
  ) {
    vi.resetModules();
    const store = new Map<string, string>();
    if (options.saved !== undefined) store.set('media-console-locale', options.saved);
    const doc = { documentElement: { lang: 'zh-CN' } };
    vi.stubGlobal('window', {});
    vi.stubGlobal('location', { search: options.search ?? '' });
    vi.stubGlobal('navigator', { language: options.language ?? 'zh-CN' });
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
    const mod = await import('../web/i18n.js');
    return { ...mod, store, doc };
  }
  it('按查询参数、本地存储、浏览器语言依次选择界面语言', async () => {
    expect((await load({ search: '?lang=en', saved: 'zh', language: 'zh-CN' })).locale()).toBe('en');
    expect((await load({ search: '?lang=zh', saved: 'en', language: 'en-US' })).locale()).toBe('zh');
    expect((await load({ search: '?lang=fr', saved: 'en', language: 'zh-CN' })).locale()).toBe('en');
    expect((await load({ saved: 'en', language: 'zh-CN' })).locale()).toBe('en');
    expect((await load({ saved: 'fr', language: 'en-GB' })).locale()).toBe('en');
    expect((await load({ language: 'zh-TW' })).locale()).toBe('zh');
    expect((await load({ broken: true, language: 'en-US' })).locale()).toBe('en');
    vi.unstubAllGlobals();
    vi.resetModules();
    expect((await import('../web/i18n.js')).locale()).toBe('zh');
  });
  it('切换语言时持久化、更新页面语言并通知订阅者', async () => {
    const { locale, setLocale, subscribe, store, doc } = await load({ language: 'zh-CN' });
    const calls = vi.fn();
    const stop = subscribe(calls);
    setLocale('en');
    expect(locale()).toBe('en');
    expect(store.get('media-console-locale')).toBe('en');
    expect(doc.documentElement.lang).toBe('en');
    expect(calls).toHaveBeenCalledTimes(1);
    setLocale('en');
    expect(calls).toHaveBeenCalledTimes(1);
    setLocale('zh');
    expect(calls).toHaveBeenCalledTimes(2);
    expect(doc.documentElement.lang).toBe('zh-CN');
    stop();
    setLocale('en');
    expect(calls).toHaveBeenCalledTimes(2);
    const broken = await load({ broken: true });
    broken.setLocale('en');
    expect(broken.locale()).toBe('en');
  });
  it('按当前语言翻译并依次替换占位符，缺失英文时回退中文', async () => {
    const zh = await load({ language: 'zh-CN' });
    expect(zh.tr('未知')).toBe('未知');
    expect(zh.tr('已保存 {}。{}', '接口', 'ok')).toBe('已保存 接口。ok');
    expect(zh.tr('已保存 {}。{}', '接口')).toBe('已保存 接口。');
    expect(zh.tr('已保存 {}。{}')).toBe('已保存 {}。{}');
    const english = await load({ language: 'en-US' });
    expect(english.tr('未知')).toBe('Unknown');
    expect(english.tr('已保存 {}。{}', 'profile', 'done')).toBe('Saved profile. done');
    expect(english.tr('未收录的文案 {}', 1)).toBe('未收录的文案 1');
    english.setLocale('zh');
    expect(english.tr('未知')).toBe('未知');
  });
});
