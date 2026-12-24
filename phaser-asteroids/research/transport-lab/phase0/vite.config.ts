import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: true,
    rollupOptions: {
      input: {
        'snapshot-size': fileURLToPath(new URL('./snapshot-size.ts', import.meta.url)),
        'delivery-check': fileURLToPath(new URL('./delivery-check.ts', import.meta.url)),
      },
    },
    outDir: fileURLToPath(new URL('../../../dist-lab/transport-phase0', import.meta.url)),
    target: 'node22',
  },
});
