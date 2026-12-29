import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
export default defineConfig({
  root: fileURLToPath(new URL('./web/', import.meta.url)),
  build: {
    outDir: fileURLToPath(new URL('./dist/web/', import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: {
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
