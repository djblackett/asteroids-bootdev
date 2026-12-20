// Ranked verification inside the real Workers runtime, locally (workerd via `wrangler dev --local`; nothing is deployed): the live
// TypeScript verifier, the frozen 1.2.0 engine and the Rust/WASM verifier on the research corpus. Wall time per request measured
// from outside (in-isolate clocks stop during CPU work); the loopback round trip is measured with an empty body and reported.
//
//   node research/rust-sim/harness/workerd-bench.mjs [--reps N] [--only name]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.resolve(root, '../../server');
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const REPS = Number(arg('--reps', 9));
const ONLY = arg('--only', '');
const PORT = 8793;

const wrangler = spawn(process.execPath, [path.join(serverDir, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--local', '-c', path.join(root, 'workerd/wrangler.toml'), '--port', String(PORT)], {
  cwd: path.join(root, 'workerd'),
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
wrangler.stdout.on('data', (d) => (log += d));
wrangler.stderr.on('data', (d) => (log += d));
process.on('exit', () => wrangler.kill());

const url = (p, e) => `http://127.0.0.1:${PORT}${p}?limit=${e.options.maxTicks ?? 72000}${e.options.timeLimitTicks !== undefined ? '&timeLimit=1' : ''}`;
async function ready() {
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).status) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`wrangler dev did not start:\n${log}`);
}
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.round((a.length - 1) * p)];

try {
  await ready();
  const corpus = JSON.parse(fs.readFileSync(path.join(root, 'results/corpus/corpus.json'), 'utf8')).filter((e) => !ONLY || e.name.includes(ONLY));
  // Loopback + routing overhead.
  const rtt = [];
  for (let i = 0; i < 30; i++) {
    const t = performance.now();
    await (await fetch(`http://127.0.0.1:${PORT}/none`, { method: 'POST', body: '{}' })).text();
    rtt.push(performance.now() - t);
  }
  const rows = [];
  for (const e of corpus) {
    const body = fs.readFileSync(path.join(root, e.file));
    const verdicts = new Set();
    for (const impl of ['read', 'parse', 'frozen', 'ts', 'wasm']) {
      const times = [];
      let first = null;
      for (let i = 0; i < REPS + 1; i++) {
        const t = performance.now();
        const text = await (await fetch(url(`/${impl}`, e), { method: 'POST', body })).text();
        const ms = performance.now() - t;
        if (i === 0) first = ms;
        else times.push(ms);
        if (impl !== 'read' && impl !== 'parse') verdicts.add(text);
      }
      rows.push({ replay: e.name, ticks: e.ticks, bytes: e.bytes, impl, firstMs: first, p50: q(times, 0.5), min: Math.min(...times), max: Math.max(...times), p95: q(times, 0.95) });
      console.error(`${e.name} ${impl}: p50 ${q(times, 0.5).toFixed(1)} ms`);
    }
    if (verdicts.size !== 1) throw new Error(`${e.name}: workerd implementations disagree:\n${[...verdicts].join('\n')}`);
  }
  const result = { runtime: 'workerd (wrangler dev --local)', node: process.version, loopbackMs: { p50: q(rtt, 0.5), p95: q(rtt, 0.95) }, reps: REPS, rows };
  fs.writeFileSync(path.join(root, 'results/workerd-matrix.json'), JSON.stringify(result, null, 2));
  console.log(`loopback round trip p50 ${q(rtt, 0.5).toFixed(2)} ms (included below)\n`);
  console.log('| replay | ticks | KiB | impl | first request ms | p50 ms | min | p95 | max | p50 minus body receipt |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const read = rows.find((x) => x.replay === r.replay && x.impl === 'read');
    console.log(`| ${r.replay} | ${r.ticks} | ${(r.bytes / 1024).toFixed(0)} | ${r.impl} | ${r.firstMs.toFixed(1)} | ${r.p50.toFixed(1)} | ${r.min.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.max.toFixed(1)} | ${r.impl === 'read' ? '-' : (r.p50 - read.p50).toFixed(1)} |`);
  }
} finally {
  wrangler.kill();
}
