/** Builds the offline network lab into dist-lab/sim: `main.js` (prediction), `interp.js` (interpolation) and `bandwidth.js` (snapshot sizes), `residual.js` (catch-up residuals) and `combat.js` (combat consistency). */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: true,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./sim/main.ts', import.meta.url)),
        interp: fileURLToPath(new URL('./sim/interp.ts', import.meta.url)),
        bandwidth: fileURLToPath(new URL('./sim/bandwidth.ts', import.meta.url)),
        residual: fileURLToPath(new URL('./sim/residual.ts', import.meta.url)),
        combat: fileURLToPath(new URL('./sim/combat.ts', import.meta.url)),
      },
    },
    outDir: fileURLToPath(new URL('../dist-lab/sim', import.meta.url)),
    emptyOutDir: true,
    target: 'node22',
  },
});
