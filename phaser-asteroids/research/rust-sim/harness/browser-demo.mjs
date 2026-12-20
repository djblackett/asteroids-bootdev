// Runs the research demo's benchmark mode (demo/main.ts ?bench=N) in a real browser, headless: the TypeScript GameSim and the
// Rust/WASM sim in lockstep in that browser's engine, with timings and the first tick at which their full states differ.
//
//   npx vite build --config research/rust-sim/demo/vite.config.ts      (in phaser-asteroids)
//   node research/rust-sim/harness/browser-demo.mjs <browser.exe> [ticks]
//   node research/rust-sim/harness/browser-demo.mjs adb:<serial> [ticks]     Chrome on an Android device or emulator (adb reverse)
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [exe, ticks = '20000'] = process.argv.slice(2);
if (!exe) throw new Error('usage: browser-demo.mjs <browser.exe> [ticks]');
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist-demo');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css' };

const report = await new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.end('ok');
        server.close();
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      });
      return;
    }
    const file = path.join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/$/, '/index.html'));
    if (!file.startsWith(dist) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const url = `http://127.0.0.1:${port}/index.html?bench=${ticks}`;
    setTimeout(() => (console.error('timed out'), process.exit(1)), 600_000).unref();
    if (exe.startsWith('adb:')) {
      const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
      const adb = (...a) => execFileSync(path.join(sdk, 'platform-tools', 'adb'), ['-s', exe.slice(4), ...a]);
      adb('reverse', `tcp:${port}`, `tcp:${port}`);
      adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${url}'`, 'com.android.chrome');
      return;
    }
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-demo-'));
    const args = /firefox/i.test(exe)
      ? ['-headless', '-no-remote', '-profile', profile, url]
      : ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', url];
    const child = spawn(exe, args, { stdio: 'ignore' });
    process.on('exit', () => child.kill());
  });
});
console.log(JSON.stringify(report, null, 2));
process.exit(0); // the browser child would otherwise keep the event loop alive
