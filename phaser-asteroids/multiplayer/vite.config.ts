import { defineConfig } from 'vite';

/**
 * The multiplayer server as one self-contained file: `vite build --config multiplayer/vite.config.ts` writes dist-mp/server.js with
 * the `ws` library bundled in, so a host needs Node and nothing else (no node_modules, no npm install). `ws` finds its optional
 * native helpers (bufferutil, utf-8-validate) with a try/catch at run time and falls back to JavaScript, which is fine at this load.
 */
export default defineConfig({
  // The server serves no static assets of its own here (the game is a static site elsewhere); nothing to copy into dist-mp.
  publicDir: false,
  build: {
    ssr: 'multiplayer/server.ts',
    outDir: 'dist-mp',
    emptyOutDir: true,
    target: 'node20',
    minify: false,
    sourcemap: true,
  },
  ssr: { noExternal: true, external: ['bufferutil', 'utf-8-validate'] },
});
