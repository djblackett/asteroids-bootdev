/** Builds the offline network lab into dist-lab/sim. */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: fileURLToPath(new URL('./sim/main.ts', import.meta.url)),
    outDir: fileURLToPath(new URL('../dist-lab/sim', import.meta.url)),
    emptyOutDir: true,
    target: 'node22',
  },
});
