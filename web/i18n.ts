import { en } from './locale-en.js';

export type Locale = 'zh' | 'en';
const storageKey = 'media-console-locale';
const listeners = new Set<() => void>();

function detect(): Locale {
  if (typeof window === 'undefined') return 'zh';
  const query = new URLSearchParams(location.search).get('lang');
  if (query === 'en' || query === 'zh') return query;
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === 'en' || saved === 'zh') return saved;
  } catch {
    // 隐私模式或存储被禁用时忽略，继续按浏览器语言判断。
  }
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}
let current: Locale = detect();

export function locale(): Locale {
  return current;
}
export function setLocale(next: Locale) {
  if (next === current) return;
  current = next;
  try {
    localStorage.setItem(storageKey, next);
  } catch {
    // 存储不可用时仅本次会话生效。
  }
  if (typeof document !== 'undefined') document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
  for (const listener of listeners) listener();
}
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
// 以中文原文为键取当前语言文案；{} 依次替换为传入的参数。缺少英文时退回中文。
export function tr(text: string, ...values: unknown[]): string {
  const template = current === 'en' ? (en[text] ?? text) : text;
  if (!values.length) return template;
  let index = 0;
  return template.replace(/\{\}/g, () => String(values[index++] ?? ''));
}
