/** Builds the offline network lab into dist-lab/sim: `main.js` (prediction) and `interp.js` (interpolation). */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: true,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./sim/main.ts', import.meta.url)),
        interp: fileURLToPath(new URL('./sim/interp.ts', import.meta.url)),
      },
    },
    outDir: fileURLToPath(new URL('../dist-lab/sim', import.meta.url)),
    emptyOutDir: true,
    target: 'node22',
  },
});
