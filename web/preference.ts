import { useState } from 'react';

// 仅记录界面偏好。浏览器禁用存储时仍允许本次会话切换。
export function usePreference<T extends string>(key: string, choices: readonly T[], fallback: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const saved = localStorage.getItem(key);
      return choices.find((choice) => choice === saved) ?? fallback;
    } catch {
      return fallback;
    }
  });
  return [
    value,
    (next: T) => {
      setValue(next);
      try {
        localStorage.setItem(key, next);
      } catch {
        // 本次会话已经生效。
      }
    },
  ] as const;
}
