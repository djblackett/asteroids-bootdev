/** Builds the lab's pages into dist-lab/web. Separate from the game's build, which never sees this folder. */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: at('./web'),
  base: './',
  publicDir: at('../public'),
  build: {
    outDir: at('../dist-lab/web'),
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      input: { viewer: at('./web/viewer.html'), client: at('./web/client.html'), server: at('./web/server.html') },
    },
  },
});
