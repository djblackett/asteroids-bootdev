// Paths and fixtures shared by the research drivers (source under vitest, or bundled into dist/ by vite.harness.config.ts).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

function findRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(dir, 'crates', 'hh-sim', 'Cargo.toml'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) throw new Error('research/rust-sim not found above this script');
    dir = up;
  }
}

/** research/rust-sim */
export const RUST_ROOT = findRoot();
/** phaser-asteroids */
export const GAME_ROOT = path.resolve(RUST_ROOT, '../..');
export const WASM_FILE = path.join(RUST_ROOT, 'target/wasm32-unknown-unknown/release/hh_wasm.wasm');
export const NATIVE_EXE = path.join(RUST_ROOT, 'target/release', process.platform === 'win32' ? 'hh-native.exe' : 'hh-native');

export interface Fixture {
  name: string;
  note: string;
  options: { maxTicks: number; requireGameOver: boolean; timeLimitTicks?: number };
  expected: unknown;
  replay: unknown;
}

export function loadFixtures(version = '1.2.0'): Fixture[] {
  const dir = path.join(GAME_ROOT, 'server/rules', version, 'fixtures');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json.gz'))
    .map((f) => ({ name: f.replace('.json.gz', ''), ...(JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString('utf8')) as Omit<Fixture, 'name'>) }));
}
