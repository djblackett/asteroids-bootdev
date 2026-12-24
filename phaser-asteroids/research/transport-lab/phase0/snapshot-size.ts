/**
 * Phase 0: does a snapshot fit in one datagram when it must be decodable on its own?
 *
 * The shipped compression (permessage-deflate with context takeover) codes each snapshot against the ones before it, so it needs
 * every earlier frame, in order: it cannot be used over a lossy or unordered channel. This plays the same seeded four-ship round as
 * lab/sim/bandwidth.ts and measures self-contained encodings instead. The binary one is a SIZE ESTIMATE: it writes real bytes at the
 * precision the wire uses today, but there is no decoder, so nothing here shows that it round-trips.
 *
 *   npx vite build --config research/transport-lab/phase0/vite.config.ts && node dist-lab/transport-phase0/snapshot-size.js
 */
import { deflateRawSync } from 'node:zlib';
import { seededRng } from '../../../src/core/rng';
import { PROTOCOL_VERSION, type ServerMessage, type SnapshotMessage } from '../../../src/net/protocol';
import { GameServer, type Session } from '../../../src/net/server/gameServer';

interface Capture {
  session: Session;
  frames: string[];
}

function connect(server: GameServer, name: string): Capture {
  const frames: string[] = [];
  const session = server.connect({ send: (text) => void frames.push(text), close: () => undefined }, '10.0.0.1');
  if (!session) throw new Error('refused');
  session.receive(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name }));
  return { session, frames };
}

/** The same play as lab/sim/bandwidth.ts, for any seed and length. */
function play(seed: number, seconds: number): string[] {
  const server = new GameServer({ seed, timing: { countdownTicks: 3 } });
  const players = ['Ada', 'Bob', 'Cy', 'Di'].map((name) => connect(server, name));
  const [host, ...guests] = players as [Capture, ...Capture[]];
  host.session.receive(JSON.stringify({ t: 'create', mode: 'coop', public: false }));
  const room = (host.frames.map((f) => JSON.parse(f) as ServerMessage).find((m) => m.t === 'room') as Extract<ServerMessage, { t: 'room' }>).room;
  for (const g of guests) g.session.receive(JSON.stringify({ t: 'join', code: room.code }));
  host.session.receive(JSON.stringify({ t: 'start' }));
  const rng = seededRng(seed);
  const choice = players.map(() => [0, 0, 0] as [number, number, number]);
  const seq = players.map(() => 0);
  for (let tick = 0; tick < seconds * 60 + 10; tick++) {
    if (tick % 2 === 0) {
      players.forEach((p, i) => {
        if (rng() < 1 / 15) choice[i] = [Math.round((rng() * 2 - 1) * 1000) / 1000, rng() < 0.7 ? 1 : 0, rng() < 0.5 ? 1 : 0];
        p.session.receive(JSON.stringify({ t: 'in', s: seq[i], c: [choice[i], choice[i]] }));
        seq[i] = (seq[i] as number) + 2;
      });
    }
    server.tick();
    for (const r of server.rooms.values()) for (const ship of r.sim?.players ?? []) if (ship.lives === 1) ship.lives = 3;
  }
  return host.frames.filter((f) => f.startsWith('{"t":"snap"')).slice(30);
}

class Bytes {
  private readonly parts: number[] = [];
  u8(v: number): this {
    this.parts.push(Math.max(0, Math.round(v)) & 255);
    return this;
  }
  u16(v: number): this {
    return this.u8((Math.round(v) >> 8) & 255).u8(Math.round(v) & 255);
  }
  u32(v: number): this {
    return this.u16(Math.floor(v / 65536) & 65535).u16(Math.round(v) & 65535);
  }
  f32(v: number): this {
    const b = Buffer.alloc(4);
    b.writeFloatLE(v);
    this.parts.push(...b);
    return this;
  }
  px(x: number, y: number): this {
    return this.u16((x * 10) & 65535).u16((y * 10) & 65535);
  }
  text(s: string): this {
    const b = Buffer.from(s);
    this.u16(b.length).parts.push(...b);
    return this;
  }
  done(): Buffer {
    return Buffer.from(this.parts);
  }
}

function binary(s: SnapshotMessage): { all: Buffer; me: number; events: number } {
  const b = new Bytes().u8(1).u32(s.tick).u16(s.round).u32(s.ack + 1).u16(s.idle ?? 0).f32(s.time).u8(s.over ? 1 : 0).u16(s.shake * 1000).u16(s.slow * 1000);
  b.u8(s.ships.length);
  for (const [n, c, x, y, r, lives, score, flags, boost] of s.ships) b.u8(n * 16 + c).px(x, y).u16((r / 360) * 65535).u8(lives).u32(score).u8(flags).u16(boost * 1000);
  b.u8(s.ast.length);
  for (const [id, x, y, r, arch, hp, max, dying, death, flash] of s.ast) b.u16(id).px(x, y).u8(r).u8(arch * 128 + hp * 16 + max * 2 + dying).u16(death * 1000).u8(flash * 100);
  b.u8(s.shots.length);
  for (const [id, x, y, vx, vy, owner, charged] of s.shots) b.u16(id).px(x, y).px(vx, vy).u8(owner * 2 + charged);
  b.u8(s.ufos.length);
  for (const [id, x, y, type, blink] of s.ufos) b.u16(id).px(x, y).u8(type * 2 + blink);
  b.u8(s.ushots.length);
  for (const [id, x, y, vx, vy] of s.ushots) b.u16(id).px(x, y).px(vx, vy);
  b.u8(s.pups.length);
  for (const [id, x, y, type, life] of s.pups) b.u16(id).px(x, y).u8(type).u16(life * 1000);
  b.u8(s.lasers.length);
  for (const [o, x0, y0, x1, y1, t, life] of s.lasers) b.u8(o).px(x0, y0).px(x1, y1).u16(t * 1000).u16(life * 1000);
  b.u8(s.pfx.length);
  for (const [x, y, type, age] of s.pfx) b.px(x, y).u8(type).u16(age * 1000);
  b.u8(s.vfx.length);
  for (const [x, y, r, depth, age] of s.vfx) b.px(x, y).u16(r).u8(depth).u16(age * 1000);
  b.u8(s.lfx.length);
  for (const flash of s.lfx) {
    b.u8(flash.length).u16((flash[0] ?? 0) * 1000);
    for (let i = 1; i + 1 < flash.length; i += 2) b.px(flash[i] as number, flash[i + 1] as number);
  }
  b.text(s.combo.length > 1 ? JSON.stringify(s.combo) : String(s.combo[0]));
  // The player's own ship: every number as a 32-bit float, every flag as a byte. (The prediction gets doubles today.)
  const beforeMe = b.done().length;
  const walk = (v: unknown): void => {
    if (typeof v === 'number') b.f32(v);
    else if (typeof v === 'object' && v !== null) Object.values(v).forEach(walk);
    else b.u8(v ? 1 : 0);
  };
  walk(s.me);
  const beforeEvents = b.done().length;
  b.text(s.ev.length ? JSON.stringify(s.ev) : '');
  const all = b.done();
  return { all, me: beforeEvents - beforeMe, events: all.length - beforeEvents };
}

const row = (name: string, sizes: number[]): Record<string, number | string> => {
  const s = [...sizes].sort((a, b) => a - b);
  const q = (p: number): number => s[Math.min(s.length - 1, Math.floor(p * s.length))] as number;
  const over = (n: number): number => Math.round((10000 * s.filter((v) => v > n).length) / s.length) / 100;
  return { encoding: name, mean: Math.round(s.reduce((a, b) => a + b, 0) / s.length), p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1), 'over 1100 B %': over(1100), 'over 1200 B %': over(1200) };
};

const seconds = Number(process.argv[2] ?? 180);
// The dictionary comes from a different seed than any that is measured.
const dictionary = Buffer.from(play(99, 60).filter((_, i) => i % 150 === 0).join('').slice(-32768));
const out: unknown[] = [];
for (const seed of [7, 1, 2, 3]) {
  const frames = play(seed, seconds);
  const parsed = frames.map((f) => JSON.parse(f) as SnapshotMessage);
  const bin = parsed.map(binary);
  const entry = {
    seed,
    seconds,
    snapshots: frames.length,
    asteroidsMax: Math.max(...parsed.map((s) => s.ast.length)),
    shotsMax: Math.max(...parsed.map((s) => s.shots.length)),
    rows: [
      row('JSON (today, before deflate)', frames.map((f) => Buffer.byteLength(f))),
      row('JSON, deflate alone (level 3)', frames.map((f) => deflateRawSync(f, { level: 3 }).length)),
      row('JSON, deflate with preset dictionary (level 3)', frames.map((f) => deflateRawSync(f, { level: 3, dictionary }).length)),
      row('binary estimate', bin.map((b) => b.all.length)),
      row('binary estimate, own ship part', bin.map((b) => b.me)),
      row('binary estimate, events part (JSON)', bin.map((b) => b.events)),
    ],
  };
  out.push(entry);
  console.error(`seed ${seed}: ${frames.length} snapshots, up to ${entry.asteroidsMax} asteroids, ${entry.shotsMax} shots`);
  console.error(entry.rows.map((r) => Object.values(r).join(' | ')).join('\n'));
}
console.log(JSON.stringify(out, null, 1));
