/** Builds the research harness entries (TypeScript reference + WASM drivers) into research/rust-sim/dist as Node scripts. */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const entry = (name: string) => fileURLToPath(new URL(`./harness/${name}.ts`, import.meta.url));

const ENTRIES = ['diff', 'bench'];

export default defineConfig({
  build: {
    ssr: true,
    rollupOptions: { input: Object.fromEntries(ENTRIES.map((e) => [e, entry(`${e}-main`)])) },
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
    target: 'node22',
  },
  logLevel: 'warn',
});
