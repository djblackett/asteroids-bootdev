// Runs the math probe inside a real browser (Chrome, Edge, Firefox) and writes the browser's own results in mathprobe's format,
// so `mathprobe <file>` shows which implementation that browser's Math.sin / cos / atan2 / exp / pow / hypot match.
//
//   node harness/browser-mathprobe.mjs <browser.exe> <out.bin> [samples]
//
// The page POSTs its results back to a local server; the browser runs headless with a throwaway profile and is killed afterwards.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const [exe, out, samplesArg] = process.argv.slice(2);
if (!exe || !out) throw new Error('usage: browser-mathprobe.mjs <browser.exe> <out.bin> [samples]');
const N = Number(samplesArg ?? 200_000);

// The generator, verbatim from mathprobe-gen.mjs, run in the page (so inputs are produced by the browser too).
const pageScript = `
const N = ${N};
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const r = rng(12345); const u = (a, b) => a + (b - a) * r(); const deg = (d) => (d * Math.PI) / 180;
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
const data = new Float64Array(cases.length * N * 3);
let o = 0;
for (const [, id, gen] of cases) for (let i = 0; i < N; i++) {
  const [x, y] = gen(); data[o++] = x; data[o++] = y; data[o++] = id === 0 || id === 1 || id === 3 ? fns[id](x) : fns[id](x, y);
}
fetch('/result', { method: 'POST', body: data.buffer, headers: { 'x-ua': navigator.userAgent } });
window.__cases = cases.map(([n, id]) => [n, id]);
fetch('/cases', { method: 'POST', body: JSON.stringify(window.__cases) });
`;

let cases = null;
let result = null;
let ua = '';
const done = new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>probe</title><script>${pageScript}</script>`);
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url === '/cases') cases = JSON.parse(body.toString());
      else {
        result = body;
        ua = req.headers['x-ua'] ?? '';
      }
      res.end('ok');
      if (cases && result) {
        server.close();
        resolve();
      }
    });
  });
  server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/`;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-mathprobe-'));
    const firefox = /firefox/i.test(exe);
    const args = firefox
      ? ['-headless', '-no-remote', '-profile', profile, url]
      : ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', url];
    const child = spawn(exe, args, { stdio: 'ignore' });
    done.then(() => child.kill());
    setTimeout(() => {
      child.kill();
      console.error('timed out');
      process.exit(1);
    }, 180_000).unref();
  });
});
await done;
const head = Buffer.alloc(4);
head.writeUInt32LE(cases.length);
const parts = [head];
const per = N * 3 * 8;
cases.forEach(([name, id], i) => {
  const nameBuf = Buffer.from(name, 'utf8');
  const h = Buffer.alloc(12);
  h.writeUInt32LE(nameBuf.length, 0);
  h.writeUInt32LE(id, 4);
  h.writeUInt32LE(N, 8);
  parts.push(h, nameBuf, result.subarray(i * per, (i + 1) * per));
});
fs.writeFileSync(out, Buffer.concat(parts));
console.log(`${ua}\nwrote ${cases.length} cases x ${N} to ${out}`);
setTimeout(() => process.exit(0), 200);
