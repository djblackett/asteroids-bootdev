// Runs the FROZEN ranked engine (server/rules/<version>/engine.mjs) on its own reference fixtures inside a real browser, and
// compares every result with the one recorded when the engine was frozen (Node). A browser whose results differ would also have
// computed a different game while the player was playing it, so its ranked runs would not verify on the server.
//
//   node harness/browser-fixtures.mjs <browser.exe> [rulesVersion]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const [exe, version = '1.2.0'] = process.argv.slice(2);
if (!exe) throw new Error('usage: browser-fixtures.mjs <browser.exe> [rulesVersion]');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../server/rules', version);
const engineSource = fs.readFileSync(path.join(root, 'engine.mjs'));
const fixtures = fs
  .readdirSync(path.join(root, 'fixtures'))
  .filter((f) => f.endsWith('.json.gz'))
  .map((f) => ({ name: f, ...JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(root, 'fixtures', f))).toString()) }));

const page = `<!doctype html><title>fixtures</title><script type="module">
import { verifyReplay } from '/engine.mjs';
const fixtures = await (await fetch('/fixtures.json')).json();
const results = fixtures.map((f) => { const t = performance.now(); const r = verifyReplay(f.replay, f.options); return { name: f.name, result: r, ms: performance.now() - t }; });
await fetch('/result', { method: 'POST', body: JSON.stringify({ ua: navigator.userAgent, results }) });
</script>`;

const report = await new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/engine.mjs') return res.writeHead(200, { 'content-type': 'text/javascript' }), res.end(engineSource);
    if (req.url === '/fixtures.json') return res.writeHead(200, { 'content-type': 'application/json' }), res.end(JSON.stringify(fixtures));
    if (req.method === 'GET') return res.writeHead(200, { 'content-type': 'text/html' }), res.end(page);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.end('ok');
      server.close();
      resolve(JSON.parse(Buffer.concat(chunks).toString()));
    });
  });
  server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/`;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-fixtures-'));
    const args = /firefox/i.test(exe)
      ? ['-headless', '-no-remote', '-profile', profile, url]
      : ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', url];
    const child = spawn(exe, args, { stdio: 'ignore' });
    process.on('exit', () => child.kill());
    setTimeout(() => (console.error('timed out'), process.exit(1)), 180_000).unref();
  });
});

console.log(`${report.ua}\nfrozen engine ${version}, ${fixtures.length} reference fixtures\n`);
console.log('| fixture | recorded (Node) | this browser | same result |');
console.log('|---|---|---|---|');
let bad = 0;
for (const { name, result, ms } of report.results) {
  const f = fixtures.find((x) => x.name === name);
  const same = JSON.stringify(result) === JSON.stringify(f.expected);
  if (!same) bad++;
  const s = (r) => `${r.valid ? 'valid' : 'invalid'}, score ${r.calculatedScore}, ${r.totalTicks} ticks${r.discrepancy ? ` (${r.discrepancy})` : ''}`;
  console.log(`| ${name} | ${s(f.expected)} | ${s(result)} (${ms.toFixed(0)} ms) | ${same ? 'yes' : '**NO**'} |`);
}
console.log(`\n${bad === 0 ? 'all fixtures reproduce' : `${bad} fixture(s) differ`}`);
process.exit(0);
