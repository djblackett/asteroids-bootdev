// Writes inputs and V8's own results for every transcendental the simulation core calls, so the Rust candidates can be
// checked bit for bit (crates/mathprobe). Usage: node harness/mathprobe-gen.mjs <out.bin> [samplesPerCase]
import fs from 'node:fs';

const out = process.argv[2] ?? 'results/tmp/mathprobe.bin';
const N = Number(process.argv[3] ?? 2_000_000);

// mulberry32, the game's own RNG, so the probe inputs are reproducible.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r = rng(12345);
const u = (a, b) => a + (b - a) * r();
const deg = (d) => (d * Math.PI) / 180;

// Each case: name, function id, input generator returning [x, y].
// fn ids: 0 sin, 1 cos, 2 atan2, 3 exp, 4 pow, 5 hypot
const cases = [
  ['sin(degToRad(game angle))', 0, () => [deg(u(-450, 900)), 0]],
  ['cos(degToRad(game angle))', 1, () => [deg(u(-450, 900)), 0]],
  ['sin(degToRad(integer deg))', 0, () => [deg(Math.floor(u(-400, 800))), 0]],
  ['cos(degToRad(integer deg))', 1, () => [deg(Math.floor(u(-400, 800))), 0]],
  ['sin(wide random)', 0, () => [u(-1e6, 1e6), 0]],
  ['cos(wide random)', 1, () => [u(-1e6, 1e6), 0]],
  ['atan2(dy, dx) field deltas', 2, () => [u(-1400, 1400), u(-1400, 1400)]],
  ['atan2 tiny/axis', 2, () => [r() < 0.5 ? 0 : u(-1e-9, 1e-9), u(-5, 5)]],
  ['exp(random)', 3, () => [u(-50, 50), 0]],
  ['exp(-2*dt) constants', 3, () => [-2 * (r() < 0.5 ? 1 / 60 : 1 / 120), 0]],
  ['pow(0.85|0.95, random)', 4, () => [r() < 0.5 ? 0.85 : 0.95, u(0, 6)]],
  ['pow(random, random)', 4, () => [u(0, 10), u(-20, 20)]],
  ['hypot field deltas', 5, () => [u(-1400, 1400), u(-1400, 1400)]],
  ['hypot small velocities', 5, () => [u(-1, 1) * 10 ** -Math.floor(u(0, 12)), u(-1, 1) * 10 ** -Math.floor(u(0, 12))]],
];

const fns = [Math.sin, Math.cos, (y, x) => Math.atan2(y, x), Math.exp, Math.pow, (x, y) => Math.hypot(x, y)];
const head = Buffer.alloc(4);
head.writeUInt32LE(cases.length);
const parts = [head];
for (const [name, id, gen] of cases) {
  const nameBuf = Buffer.from(name, 'utf8');
  const h = Buffer.alloc(12);
  h.writeUInt32LE(nameBuf.length, 0);
  h.writeUInt32LE(id, 4);
  h.writeUInt32LE(N, 8);
  const data = new Float64Array(N * 3);
  for (let i = 0; i < N; i++) {
    const [x, y] = gen();
    data[i * 3] = x;
    data[i * 3 + 1] = y;
    data[i * 3 + 2] = id === 0 || id === 1 || id === 3 ? fns[id](x) : fns[id](x, y);
  }
  parts.push(h, nameBuf, Buffer.from(data.buffer));
}
fs.mkdirSync(new URL('.', `file:///${process.cwd().replace(/\\/g, '/')}/${out}`).pathname.slice(1), { recursive: true });
fs.writeFileSync(out, Buffer.concat(parts));
console.log(`node ${process.version} (V8 ${process.versions.v8}): wrote ${cases.length} cases x ${N} samples to ${out}`);
