import { realpathSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Windows 临时目录可能使用 8.3 短路径。DOM 环境按真实路径加载项目内的模块。
const project = realpathSync.native(import.meta.dirname);
export default defineConfig({
  server: { fs: { allow: [project] } },
  test: {
    root: project,
    setupFiles: ['./tests/setup.ts'],
    // Windows 下多个套件还会启动独立的 stdio、JSON 和凭据进程，限制同时冷启动的数量。
    maxWorkers: process.platform === 'win32' ? 2 : undefined,
    testTimeout: 15000,
    coverage: {
      provider: 'v8',
      include: [
        'src/**/*.ts',
        'web/profile.ts',
        'web/curl.ts',
        'web/i18n.ts',
        'web/theme.ts',
        'web/restore.tsx',
        'web/confirm.tsx',
        'web/pricing.tsx',
        'web/task-cancel.tsx',
        'web/submission.tsx',
        'web/api.ts',
        'web/webdav-status.ts',
      ],
      reporter: ['text', 'html', 'json-summary'],
      thresholds: { lines: 90, statements: 90, branches: 90, functions: 90 },
    },
  },
});
