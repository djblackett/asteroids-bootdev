// Load test for the multiplayer server: N co-op rooms of 4 scripted players, against a real server process over real sockets.
//
//   npm run mp:build && node scripts/mp-load.mjs --rooms 5 --seconds 30
//   node scripts/mp-load.mjs --rooms 10 --players 4 --seconds 60 --deflate off
//   node scripts/mp-load.mjs --rooms 5 --players 4 --ai 3 --seconds 30   (each room: one scripted player and three AI teammates, MP_BOTS=1)
//   node scripts/mp-load.mjs --url wss://mp.example.com/mp --origin https://djblackett.github.io --rooms 5   (a running server)
//
// What it reports (docs/multiplayer-staging.md, "Resource estimates"): the server's tick time against its 16.7 ms budget, its CPU
// use (from /health), its memory, and what each player's connection carried on the wire (after compression). The players fly,
// shoot and boost at random, so rounds end and restart as in real play. The load generator is a separate process: on one machine
// it competes with the server for CPU, so figures taken with many rooms are a ceiling, not a floor.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};
const ROOMS = Number(arg('rooms', 5));
const PLAYERS = Number(arg('players', 4));
// AI teammates per room (docs/multiplayer-bots.md): the room's host asks for them with `addbot`; they count among the PLAYERS seats.
const AI = Number(arg('ai', 0));
if (AI < 0 || AI >= PLAYERS) throw new Error('--ai must leave at least one scripted player in the room');
const SECONDS = Number(arg('seconds', 30));
const DEFLATE = arg('deflate', 'on') !== 'off';
const PORT = Number(arg('port', 4411));
const EXTERNAL = arg('url', '');
// The page origin to present, for a server that allows only some (MP_ALLOWED_ORIGINS).
const ORIGIN = arg('origin', '');
const WARMUP = Number(arg('warmup', 5));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server = null;
const url = EXTERNAL || `ws://127.0.0.1:${PORT}/mp`;
const healthUrl = EXTERNAL ? EXTERNAL.replace(/^ws/, 'http').replace(/\/mp$/, '/health') : `http://127.0.0.1:${PORT}/health`;
if (!EXTERNAL) {
  server = spawn(process.execPath, [path.join(root, 'dist-mp', 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      MP_PORT: String(PORT),
      MP_HOST: '127.0.0.1',
      MP_LOG: '0',
      MP_DEFLATE: DEFLATE ? '1' : '0',
      MP_MAX_PER_IP: '100000',
      MP_MAX_PLAYERS: String(Math.max(PLAYERS, 4)),
      MP_BOTS: AI > 0 ? '1' : '0',
      MP_BOTS_PER_ROOM: String(Math.max(AI, 3)),
      MP_BOTS_MAX: String(Math.max(ROOMS * AI, 12)),
      MP_MAX_ROOMS: String(Math.max(ROOMS, 200)),
      MP_MAX_SESSIONS: String(Math.max(ROOMS * PLAYERS + 10, 1000)),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
}

async function health() {
  try {
    return await (await fetch(healthUrl)).json();
  } catch {
    return null;
  }
}

class Bot {
  constructor(room, index) {
    this.name = `R${room}P${index + 1}`;
    this.host = index === 0;
    this.room = room;
    this.seq = 0;
    this.snapTick = -1;
    this.snaps = 0;
    this.msgBytes = 0;
    this.phase = 'lobby';
    this.code = null;
    this.errors = [];
    this.closed = false;
    this.phi = Math.random() * 6;
    this.sent = 0;
    this.sentChars = 0;
  }

  connect(code) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { perMessageDeflate: DEFLATE ? { clientMaxWindowBits: 13 } : false, ...(ORIGIN ? { headers: { origin: ORIGIN } } : {}) });
      this.ws = ws;
      ws.on('error', reject);
      ws.on('close', (code, reason) => {
        this.closed = true;
        this.closeInfo = `${code} ${reason}`;
      });
      ws.on('message', (data) => {
        const text = data.toString();
        this.msgBytes += text.length;
        const m = JSON.parse(text);
        if (m.t === 'snap') {
          this.snaps++;
          this.snapTick = m.tick;
        } else if (m.t === 'welcome') {
          this.acks = m.acks === true;
          if (this.host) ws.send(JSON.stringify({ t: 'create', mode: 'coop', public: false }));
          else ws.send(JSON.stringify({ t: 'join', code }));
        } else if (m.t === 'room') {
          this.phase = m.room.phase;
          this.code = m.room.code;
          this.members = m.room.members.length;
          resolve();
        } else if (m.t === 'error') {
          this.errors.push(m.code);
          if (m.code !== 'room_full') return;
          reject(new Error(m.msg));
        }
      });
      ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', v: 1, name: this.name })));
      setTimeout(() => reject(new Error(`${this.name} did not join`)), 15000).unref();
    });
  }

  fly() {
    // Two commands (33 ms) per message, as the real client batches them.
    const send = () => {
      if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
      const t = Date.now() / 1000;
      const cmd = (k) => {
        const turn = Math.sin(t * 1.3 + this.phi + k * 0.016) > 0.2 ? 1 : Math.sin(t * 0.7 + this.phi) > 0 ? -1 : 0;
        const buttons = 1 | (Math.sin(t * 0.31 + this.phi) > 0.9 ? 4 : 0);
        return [turn, 1, buttons];
      };
      const text = JSON.stringify({ t: 'in', s: this.seq, c: [cmd(0), cmd(1)], ...(this.acks && this.snapTick >= 0 ? { a: this.snapTick } : {}) });
      this.ws.send(text);
      this.sent++;
      this.sentChars += text.length;
      this.seq += 2;
    };
    // 30 batches a second on an absolute schedule (a bare setInterval(33) delivers about 23 on Windows).
    let due = performance.now();
    const loop = () => {
      const now = performance.now();
      while (due <= now) {
        send();
        due += 1000 / 30;
      }
      this.flyTimer = setTimeout(loop, Math.max(1, due - performance.now()));
    };
    loop();
    this.pingTimer = setInterval(() => this.ws.readyState === WebSocket.OPEN && this.ws.send(JSON.stringify({ t: 'ping', c: performance.now() })), 2000);
  }

  stop() {
    clearTimeout(this.flyTimer);
    clearInterval(this.pingTimer);
    this.wire = { in: this.ws._socket?.bytesRead ?? 0, out: this.ws._socket?.bytesWritten ?? 0 };
    this.ws.close();
  }
}

async function main() {
  for (let i = 0; i < 100 && !(await health()); i++) await sleep(100);
  const started = await health();
  if (!started) throw new Error('server did not start');

  const bots = [];
  for (let r = 0; r < ROOMS; r++) {
    const host = new Bot(r, 0);
    await host.connect();
    const guests = Array.from({ length: PLAYERS - AI - 1 }, (_, i) => new Bot(r, i + 1));
    await Promise.all(guests.map((g) => g.connect(host.code)));
    bots.push(host, ...guests);
    // The host fills the free seats with AI teammates, a request at a time (the server spaces them out).
    for (let i = 0; i < AI; i++) {
      host.ws.send(JSON.stringify({ t: 'addbot' }));
      for (let wait = 0; wait < 100 && host.members < PLAYERS - AI + i + 1; wait++) await sleep(20);
      await sleep(350);
    }
    if (AI > 0 && host.members !== PLAYERS) throw new Error(`room ${r}: ${host.members}/${PLAYERS} seated (${host.errors.join(',')})`);
    host.ws.send(JSON.stringify({ t: 'start' }));
    // Each room flies from the moment it starts: building many rooms (AI teammates are added a request at a time) takes longer than
    // the server's 20 s idle limit, so players left waiting for the last room would be closed.
    for (const b of [host, ...guests]) b.fly();
  }
  console.log(`${bots.length} scripted players${AI ? ` and ${ROOMS * AI} AI teammates` : ''} in ${ROOMS} co-op rooms of ${PLAYERS}, ${SECONDS} s (+${WARMUP} s warm-up), deflate ${DEFLATE ? 'on' : 'off'}, ${EXTERNAL ? 'external server' : `server pid ${server.pid}`}`);
  await sleep(WARMUP * 1000);

  const first = await health();
  const t0 = Date.now();
  const bytes0 = bots.map((b) => ({ in: b.ws._socket.bytesRead, out: b.ws._socket.bytesWritten, snaps: b.snaps }));
  const samples = [];
  while (Date.now() - t0 < SECONDS * 1000) {
    await sleep(1000);
    const h = await health();
    if (h) samples.push(h);
  }
  const last = (await health()) ?? samples[samples.length - 1];
  const wall = (Date.now() - t0) / 1000;
  const wire = bots.map((b, i) => ({ down: b.ws._socket.bytesRead - bytes0[i].in, up: b.ws._socket.bytesWritten - bytes0[i].out, snaps: b.snaps - bytes0[i].snaps }));
  const lost = bots.filter((b) => b.closed).length;
  const why = [...new Set(bots.filter((b) => b.closed).map((b) => `${b.closeInfo} [${b.errors.join(',')}]`))].join('; ');
  for (const b of bots) b.stop();

  const max = (f) => Math.max(...samples.map(f));
  const med = (f) => {
    const v = samples.map(f).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const per = (n) => (n / bots.length / wall / 1024).toFixed(2);
  // What a player sends: the input messages (their text plus a 6-byte frame header and 4-byte mask), plus pings.
  const upKiB = bots.reduce((a, b) => a + b.sentChars + b.sent * 10, 0) / bots.length / (wall + WARMUP) / 1024;
  const trend = (v) => {
    const q = Math.max(1, Math.floor(v.length / 4));
    const avg = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
    return `${avg(v.slice(0, q)).toFixed(0)} -> ${avg(v.slice(-q)).toFixed(0)} MB`;
  };
  const rows = {
    'players / rooms': `${bots.length} / ${ROOMS}${AI ? ` (+ ${last.bots} AI teammates)` : ''}`,
    ...(AI && last.botLoad
      ? {
          'AI time per teammate-tick': `${((last.botLoad.cpuMs / Math.max(1, last.botLoad.botTicks)) * 1000).toFixed(1)} us (all bots, whole run: ${last.botLoad.cpuMs} ms over ${last.botLoad.ticks} ticks)`,
          'AI reconnects': `${last.botLoad.reconnects}`,
        }
      : {}),
    'rooms playing (end)': `${last.playing}`,
    'tick p50 (median of 1 s samples)': `${med((s) => s.tickMs.p50)} ms`,
    'tick p99 (worst 10 s window)': `${max((s) => s.tickMs.p99)} ms (budget ${last.tickMs.budget})`,
    'tick max': `${max((s) => s.tickMs.max)} ms`,
    'late pumps / dropped ticks': `${last.lateRuns - first.lateRuns} / ${last.droppedTicks - first.droppedTicks}`,
    'event-loop lag p99 (worst)': `${max((s) => s.loopLagMs.p99)} ms`,
    'server CPU (share of one core)': last.cpuS !== undefined && first.cpuS !== undefined ? `${(((last.cpuS - first.cpuS) / wall) * 100).toFixed(1)} %` : 'n/a',
    'server memory (rss / heap)': `${last.rssMb} / ${last.heapMb} MB (at the start of the measurement: ${first.rssMb} / ${first.heapMb})`,
    'memory trend (rss, first quarter -> last quarter)': trend(samples.map((s) => s.rssMb)),
    'snapshots per player per second': (wire.reduce((a, w) => a + w.snaps, 0) / bots.length / wall).toFixed(1),
    'wire down per player': `${per(wire.reduce((a, w) => a + w.down, 0))} KiB/s`,
    'wire up per player (payload + framing)': `${upKiB.toFixed(2)} KiB/s`,
    'server total out': `${((wire.reduce((a, w) => a + w.down, 0) / wall) * 8 / 1e6).toFixed(2)} Mbit/s`,
    'input messages per player per second': (bots.reduce((a, b) => a + b.sent, 0) / bots.length / (wall + WARMUP)).toFixed(1),
    'connections lost': `${lost}${why ? ` (${why})` : ''}`,
    'room faults': `${last.roomFaults}`,
  };
  for (const [k, v] of Object.entries(rows)) console.log(`${k.padEnd(36)} ${v}`);
  if (process.argv.includes('--json')) console.log(JSON.stringify({ rooms: ROOMS, players: PLAYERS, ai: AI, deflate: DEFLATE, rows }));
}

try {
  await main();
} catch (e) {
  console.log(`FAIL ${e instanceof Error ? e.stack : e}`);
  process.exitCode = 1;
} finally {
  server?.kill();
  setTimeout(() => process.exit(process.exitCode ?? 0), 200);
}
