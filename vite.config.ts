import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
export default defineConfig({
  root: fileURLToPath(new URL('./web/', import.meta.url)),
  build: {
    outDir: fileURLToPath(new URL('./dist/web/', import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // React 运行时单独成块，业务代码更新时仍可复用浏览器缓存。
          groups: [{ name: 'react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ }],
        },
      },
      onwarn(warning, forward) {
        // This is a browser-only bundle. Lucide's React Server Component markers are redundant here.
        if (
          warning.code === 'MODULE_LEVEL_DIRECTIVE' &&
          warning.message.includes('use client') &&
          /lucide-react[\\/]dist[\\/]esm[\\/]/.test(warning.id ?? warning.message)
        )
          return;
        forward(warning);
      },
    },
  },
});
