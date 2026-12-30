import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    testTimeout: 15000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'web/profile.ts', 'web/curl.ts', 'web/i18n.ts', 'web/theme.ts'],
      reporter: ['text', 'html', 'json-summary'],
      thresholds: { lines: 90, statements: 90, branches: 90, functions: 90 },
    },
  },
});
