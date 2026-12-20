/** Research demo only: `npx vite build --config research/rust-sim/demo/vite.config.ts` -> research/rust-sim/dist-demo. */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  build: { outDir: fileURLToPath(new URL('../dist-demo', import.meta.url)), emptyOutDir: true, target: 'es2022' },
  logLevel: 'warn',
});
