/**
 * Where the snapshot bytes go, and what compression buys (docs/multiplayer-congestion.md#bandwidth). The real server runs a
 * four-ship co-op round for a minute of game time on one simulated clock (no sockets), the ships flown by seeded random inputs
 * that hold each choice for about half a second and shoot half the time. Every snapshot player 1 would have been sent is then:
 *
 * - measured, as a whole and field by field (the share of the JSON each top-level field takes);
 * - compressed as permessage-deflate would (one raw deflate stream per connection, context kept, a sync flush per message),
 *   at several settings, with the zlib memory each costs per connection;
 * - turned into a wire rate at 30 Hz: payload, the WebSocket header and one TCP/IP segment's 52 bytes (with timestamps).
 *
 *   npm run lab:bandwidth [-- --seconds 60 --seed 7]
 */
import { constants, createDeflateRaw, type DeflateRaw } from 'node:zlib';
import { seededRng } from '../../src/core/rng';
import { PROTOCOL_VERSION, type ServerMessage } from '../../src/net/protocol';
import { GameServer, type Session } from '../../src/net/server/gameServer';
import { DEFLATE } from '../../multiplayer/deflate';
import { stats } from '../shared/measure';

const args = process.argv.slice(2);
const value = (name: string, fallback: number): number => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? Number(args[at + 1]) : fallback;
};
const SECONDS = value('seconds', 60);
const SEED = value('seed', 7);
/** TCP/IP headers of one segment, with the timestamp option Linux uses (20 + 20 + 12). */
const SEGMENT_HEADERS = 52;

interface Capture {
  session: Session;
  frames: string[];
}

function connect(server: GameServer, name: string): Capture {
  const frames: string[] = [];
  const session = server.connect({ send: (text) => void frames.push(text), close: () => undefined }, `10.0.0.${frames.length + 1}`);
  if (!session) throw new Error('refused');
  session.receive(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name }));
  return { session, frames };
}

function play(): string[] {
  const server = new GameServer({ seed: SEED, timing: { countdownTicks: 3 } });
  const players = ['Ada', 'Bob', 'Cy', 'Di'].map((name) => connect(server, name));
  const [host, ...guests] = players as [Capture, ...Capture[]];
  host.session.receive(JSON.stringify({ t: 'create', mode: 'coop', public: false }));
  const room = (host.frames.map((f) => JSON.parse(f) as ServerMessage).find((m) => m.t === 'room') as Extract<ServerMessage, { t: 'room' }>).room;
  for (const g of guests) g.session.receive(JSON.stringify({ t: 'join', code: room.code }));
  host.session.receive(JSON.stringify({ t: 'start' }));
  const rng = seededRng(SEED);
  const choice = players.map(() => [0, 0, 0] as [number, number, number]);
  const seq = players.map(() => 0);
  const ticks = SECONDS * 60;
  for (let tick = 0; tick < ticks + 10; tick++) {
    if (tick % 2 === 0) {
      players.forEach((p, i) => {
        if (rng() < 1 / 15) choice[i] = [Math.round((rng() * 2 - 1) * 1000) / 1000, rng() < 0.7 ? 1 : 0, rng() < 0.5 ? 1 : 0];
        p.session.receive(JSON.stringify({ t: 'in', s: seq[i], c: [choice[i], choice[i]] }));
        seq[i] = (seq[i] as number) + 2;
      });
    }
    server.tick();
    // Lives topped up, so all four keep flying for the whole minute.
    for (const r of server.rooms.values()) for (const ship of r.sim?.players ?? []) if (ship.lives === 1) ship.lives = 3;
  }
  return host.frames.filter((f) => f.startsWith('{"t":"snap"')).slice(30);
}

/** One connection's permessage-deflate, as ws does it: one raw deflate stream, sync-flushed per message, the 4-byte tail dropped. */
async function compressed(frames: string[], windowBits: number, memLevel: number, level: number): Promise<number[]> {
  const z: DeflateRaw = createDeflateRaw({ windowBits, memLevel, level });
  let current = 0;
  z.on('data', (chunk: Buffer) => void (current += chunk.length));
  const sizes: number[] = [];
  for (const frame of frames) {
    current = 0;
    z.write(frame);
    await new Promise<void>((resolve) => z.flush(constants.Z_SYNC_FLUSH, () => resolve()));
    await new Promise<void>((resolve) => setImmediate(resolve));
    sizes.push(current - 4);
  }
  z.close();
  return sizes;
}

/** zlib's deflate state: (1 << (windowBits + 2)) + (1 << (memLevel + 9)), plus about 7 KiB of fixed overhead. */
const deflateMemory = (windowBits: number, memLevel: number): number => (1 << (windowBits + 2)) + (1 << (memLevel + 9)) + 7 * 1024;

const wsHeader = (payload: number): number => (payload < 126 ? 2 : payload < 65536 ? 4 : 10);
const kbps = (sizes: number[]): number => (sizes.reduce((a, n) => a + n + wsHeader(n) + SEGMENT_HEADERS, 0) / sizes.length) * 30 * 8 / 1000;

async function main(): Promise<void> {
  const frames = play();
  const bytes = frames.map((f) => Buffer.byteLength(f));
  const s = stats(bytes)!;
  console.log(`# Snapshot bandwidth: ${frames.length} snapshots to one player, four ships, seed ${SEED}, ${SECONDS} s\n`);
  console.log(`Uncompressed: mean ${s.mean.toFixed(0)} B, p95 ${s.p95.toFixed(0)} B, max ${s.max} B; at 30 Hz ${kbps(bytes).toFixed(0)} kbit/s on the wire.\n`);

  const fields = new Map<string, number>();
  for (const f of frames) {
    for (const [key, v] of Object.entries(JSON.parse(f) as Record<string, unknown>)) fields.set(key, (fields.get(key) ?? 0) + JSON.stringify(v).length + key.length + 4);
  }
  console.log('| field | mean B | share |\n|---|---:|---:|');
  for (const [key, total] of [...fields].sort((a, b) => b[1] - a[1])) {
    console.log(`| ${key} | ${(total / frames.length).toFixed(0)} | ${((100 * total) / bytes.reduce((a, b) => a + b, 0)).toFixed(1)}% |`);
  }

  console.log('\n| deflate (window bits, memLevel, level) | mean B | p95 B | ratio | kbit/s at 30 Hz | zlib memory per connection |\n|---|---:|---:|---:|---:|---:|');
  console.log(`| none | ${s.mean.toFixed(0)} | ${s.p95.toFixed(0)} | 1.00 | ${kbps(bytes).toFixed(0)} | 0 |`);
  const settings: Array<[number, number, number]> = [[15, 8, 6], [15, 8, 1], [14, 8, 3], [13, 7, 3], [12, 6, 3], [11, 6, 3], [10, 5, 3], [9, 4, 3]];
  for (const [w, m, l] of settings) {
    const sizes = await compressed(frames, w, m, l);
    const c = stats(sizes)!;
    const shipped = w === DEFLATE.serverMaxWindowBits && m === DEFLATE.zlibDeflateOptions.memLevel && l === DEFLATE.zlibDeflateOptions.level;
    console.log(`| ${w}, ${m}, ${l}${shipped ? ' (shipped)' : ''} | ${c.mean.toFixed(0)} | ${c.p95.toFixed(0)} | ${(s.mean / c.mean).toFixed(2)} | ${kbps(sizes).toFixed(0)} | ${(deflateMemory(w, m) / 1024).toFixed(0)} KiB |`);
  }

  // Fewer snapshots: what the outbound policy's slower intervals cost in bytes (each later snapshot differs more from the last).
  console.log('\n| snapshot interval (ticks) | rate | mean B (shipped deflate) | kbit/s |\n|---|---:|---:|---:|');
  for (const every of [1, 2, 3, 4, 6, 12]) {
    const subset = frames.filter((_, i) => i % every === 0);
    const sizes = await compressed(subset, DEFLATE.serverMaxWindowBits, DEFLATE.zlibDeflateOptions.memLevel, DEFLATE.zlibDeflateOptions.level);
    const mean = sizes.reduce((a, b) => a + b, 0) / sizes.length;
    console.log(`| ${every * 2} | ${(30 / every).toFixed(1)} Hz | ${mean.toFixed(0)} | ${(kbps(sizes) / every).toFixed(0)} |`);
  }
}

void main();
