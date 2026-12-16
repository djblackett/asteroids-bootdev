/** Builds the lab server into dist-lab/node. */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: fileURLToPath(new URL('./server/main.ts', import.meta.url)),
    outDir: fileURLToPath(new URL('../dist-lab/node', import.meta.url)),
    emptyOutDir: true,
    target: 'node22',
    rollupOptions: {
      output: {
        // multiplayer/server.ts starts a server when the module it is in is the one Node was told to run. In its own chunk it
        // never is, so the lab can import `startHost` from it unchanged.
        manualChunks: (id) => (id.replaceAll('\\', '/').includes('/multiplayer/server.ts') ? 'host' : undefined),
      },
    },
  },
});
