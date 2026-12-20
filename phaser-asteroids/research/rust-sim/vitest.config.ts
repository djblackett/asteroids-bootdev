/** The research differential tests: `npx vitest run --config research/rust-sim/vitest.config.ts` (after `cargo build --release -p hh-wasm --target wasm32-unknown-unknown`). */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['research/rust-sim/tests/**/*.test.ts'], environment: 'node', root: fileURLToRoot() },
});

function fileURLToRoot(): string {
  return new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
}
