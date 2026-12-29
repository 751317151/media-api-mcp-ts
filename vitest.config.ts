import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    testTimeout: 15000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'web/profile.ts', 'web/curl.ts'],
      reporter: ['text', 'html', 'json-summary'],
      thresholds: { lines: 80, statements: 80, branches: 80, functions: 80 },
    },
  },
});
