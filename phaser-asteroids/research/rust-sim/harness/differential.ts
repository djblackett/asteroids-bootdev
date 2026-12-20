// Lockstep differential runner: the TypeScript GameSim (reference) and the Rust port (through WASM) take identical inputs; after every
// tick their full state digests must agree. On the first disagreement it walks both states and reports the fields that differ.
import { GameSim } from '../../../src/core/game';
import type { GameConfig } from '../../../src/core/gameConfig';
import type { PlayerInput } from '../../../src/core/player';
import { seededRng } from '../../../src/core/rng';
import { ReplayRecorder } from '../../../src/replay/recorder';
import { FIXED_DT } from '../../../src/replay/constants';
import { toPlayerInput, toRecordedInput } from '../../../src/replay/types';
import { safestSpawn } from '../../../src/net/server/room';
import { SnapshotEncoder } from '../../../src/net/snapshotCodec';
import type { SimEvent } from '../../../src/core/game';
import { generateBotReplay } from '../../../server/testing/bot.mjs';
import { digest, dump, observableRng, type ObservableRng } from './digest';
import { FLAG_FRIENDLY_FIRE, FLAG_NO_UFOS, FLAG_SHARED_LIVES, Hh, SIM_LOCAL_TWO, SIM_ONLINE_COOP, SIM_RANKED, type InputSlot } from './wasm';

export interface Divergence {
  tick: number;
  fields: Array<{ path: string; ts: string; rust: string }>;
  tsLines: number;
  rustLines: number;
}

export interface RunResult {
  name: string;
  ticks: number;
  score: number;
  gameOver: boolean;
  divergence: Divergence | null;
  /** Gameplay-only digest agreement, also checked when full digests are compared. */
  checks: number;
}

export interface Pair {
  ts: GameSim;
  rng: ObservableRng;
  rs: number;
}

/** A pair of fresh simulations, configured the same way. */
export function makePair(hh: Hh, seed: number, kind: 'ranked' | 'coop' | 'local', opts: { shared?: boolean; ff?: boolean; ufos?: boolean } = {}): Pair {
  const rng = observableRng(seed);
  let ts: GameSim;
  let flags = opts.ufos === false ? FLAG_NO_UFOS : 0;
  if (kind === 'ranked') ts = new GameSim({ rng, ufos: opts.ufos });
  else if (kind === 'coop')
    ts = new GameSim({
      rng,
      ufos: opts.ufos,
      roster: 'dynamic',
      config: { playerCount: 2, livesMode: 'independent', friendlyFire: false, speed: [1, 1] },
      shipKillPoints: 0,
      revives: true,
      spawnPoint: (p, sim) => safestSpawn(p, sim),
    });
  else {
    const config: GameConfig = { playerCount: 2, livesMode: opts.shared ? 'shared' : 'independent', friendlyFire: !!opts.ff, speed: [1, 1] };
    ts = new GameSim({ rng, ufos: opts.ufos, config });
    if (opts.shared) flags |= FLAG_SHARED_LIVES;
    if (opts.ff) flags |= FLAG_FRIENDLY_FIRE;
  }
  const mode = kind === 'ranked' ? SIM_RANKED : kind === 'coop' ? SIM_ONLINE_COOP : SIM_LOCAL_TWO;
  return { ts, rng, rs: hh.x.sim_new(seed >>> 0, mode, flags) };
}

export function compare(hh: Hh, pair: Pair, tick: number, full = true): Divergence | null {
  const a = digest(pair.ts, pair.rng, full).big();
  const b = BigInt.asUintN(64, hh.x.sim_digest(pair.rs, full ? 1 : 0));
  if (a === b) return null;
  const tl = dump(pair.ts, pair.rng, full);
  const rl = hh.dump(pair.rs, full);
  const fields: Divergence['fields'] = [];
  const n = Math.max(tl.length, rl.length);
  for (let i = 0; i < n && fields.length < 12; i++) {
    if (tl[i] === rl[i]) continue;
    const [tp, tv] = split(tl[i]);
    const [rp, rv] = split(rl[i]);
    fields.push({ path: tp === rp ? tp : `${tp} | ${rp}`, ts: show(tv), rust: show(rv) });
  }
  return { tick, fields, tsLines: tl.length, rustLines: rl.length };
}

function split(line: string | undefined): [string, string] {
  if (line === undefined) return ['<end>', ''];
  const i = line.lastIndexOf('=');
  return [line.slice(0, i), line.slice(i + 1)];
}
function show(v: string): string {
  if (/^[0-9a-f]{16}$/.test(v)) {
    const b = new DataView(new ArrayBuffer(8));
    b.setBigUint64(0, BigInt('0x' + v));
    return `${b.getFloat64(0)} (${v})`;
  }
  return v;
}

function toSlots(inputs: ReadonlyArray<PlayerInput | null | undefined>): InputSlot[] {
  return Array.from(inputs, (x) => x);
}

/** Steps both, then compares. */
export function stepPair(hh: Hh, pair: Pair, dt: number, inputs: ReadonlyArray<PlayerInput | null | undefined>, earlier?: ReadonlyArray<PlayerInput | null | undefined>): void {
  pair.ts.stepAll(dt, inputs as ReadonlyArray<PlayerInput | null>, earlier);
  hh.step(pair.rs, dt, toSlots(inputs), earlier ? toSlots(earlier) : undefined);
}

export function freePair(hh: Hh, pair: Pair): void {
  hh.x.sim_free(pair.rs);
}

/** Inputs the bot of server/testing/bot.mjs would play (generated against the TS engine), as effective PlayerInputs per tick. */
export function botInputs(seed: number, o: { stress?: boolean; spin?: boolean; idle?: boolean; maxTicks?: number }): { inputs: PlayerInput[]; replay: unknown } {
  const inputs: PlayerInput[] = [];
  const engine = {
    GameSim,
    ReplayRecorder,
    seededRng,
    toRecordedInput,
    FIXED_DT,
    toPlayerInput: (r: Parameters<typeof toPlayerInput>[0]) => {
      const e = toPlayerInput(r);
      inputs.push(e);
      return e;
    },
  };
  const { replay } = generateBotReplay(engine, { seed, ...o });
  return { inputs, replay };
}

/** Plays a fixed input list in lockstep (one-player ranked). */
export function runInputs(hh: Hh, name: string, seed: number, inputs: readonly PlayerInput[], every = 1, extraTicks = 120): RunResult {
  const pair = makePair(hh, seed, 'ranked');
  let checks = 0;
  let div: Divergence | null = compare(hh, pair, -1);
  let tick = 0;
  try {
    for (; tick < inputs.length + extraTicks && !div; tick++) {
      stepPair(hh, pair, FIXED_DT, [inputs[tick] ?? { rotate: 0, move: 0, shoot: false }]);
      if (tick % every === 0 || tick >= inputs.length - 2) {
        checks++;
        div = compare(hh, pair, tick);
      }
    }
    return { name, ticks: tick, score: pair.ts.totalScore, gameOver: pair.ts.isGameOver, divergence: div, checks };
  } finally {
    freePair(hh, pair);
  }
}

/** Deterministic random inputs for any number of ships; occasionally null (a quiet tick) or missing slots. */
export function randomInput(r: () => number, raw: boolean): PlayerInput {
  const q = (v: number) => (raw ? v : Math.round(v * 1000) / 1000);
  const style = r();
  const input: PlayerInput = {
    rotate: style < 0.3 ? 0 : q(r() * 2 - 1),
    move: style < 0.15 ? 0 : q(r() < 0.7 ? 1 : r() * 2 - 1),
    shoot: r() < 0.55,
    laser: r() < 0.04,
    boost: r() < 0.03,
  };
  if (r() < 0.35) input.steer = { heading: raw ? r() * 360 : Math.round(r() * 36000) / 100, mode: r() < 0.5 ? 'assist' : 'point' };
  return input;
}

/** Local two-player (fixed roster) with held random inputs. */
export function runLocal(hh: Hh, name: string, seed: number, ticks: number, opts: { shared?: boolean; ff?: boolean }): RunResult {
  const pair = makePair(hh, seed, 'local', opts);
  const r = seededRng(seed ^ 0x5bd1e995);
  const held: PlayerInput[] = [randomInput(r, false), randomInput(r, false)];
  let div = compare(hh, pair, -1);
  let checks = 0;
  let tick = 0;
  try {
    for (; tick < ticks && !div; tick++) {
      for (let i = 0; i < 2; i++) if (r() < 0.08) held[i] = randomInput(r, false);
      stepPair(hh, pair, FIXED_DT, held);
      checks++;
      div = compare(hh, pair, tick);
      if (pair.ts.isGameOver && tick > 0 && r() < 0.02) break;
    }
    return { name, ticks: tick, score: pair.ts.totalScore, gameOver: pair.ts.isGameOver, divergence: div, checks };
  } finally {
    freePair(hh, pair);
  }
}

/**
 * An online co-op room: ships join and leave over the run (a dynamic roster), inputs are raw (unrounded) and arrive late
 * (null slots: no command this tick) or as catch-up `earlier` commands, the way Room.stepRound feeds the sim.
 */
export function runCoop(hh: Hh, name: string, seed: number, ticks: number, maxShips = 4, snapshots = true): RunResult {
  const pair = makePair(hh, seed, 'coop');
  const tsEnc = new SnapshotEncoder();
  const rsEnc = hh.x.snap_new();
  const r = seededRng(seed ^ 0x27d4eb2f);
  let nextShip = 1;
  const held = new Map<number, PlayerInput>();
  let div = compare(hh, pair, -1);
  let checks = 0;
  let tick = 0;
  const join = () => {
    const n = nextShip++;
    pair.ts.addPlayer(n);
    if (hh.x.sim_add_player(pair.rs, n) !== 0) throw new Error(`rust add_player ${n} failed`);
    held.set(n, randomInput(r, true));
  };
  try {
    join();
    for (; tick < ticks && !div; tick++) {
      const ships = pair.ts.players.length;
      if (ships < maxShips && r() < 0.004) join();
      else if (ships > 1 && r() < 0.002) {
        const victim = pair.ts.players[Math.floor(r() * ships)]!.playerNumber;
        pair.ts.removePlayer(victim);
        hh.x.sim_remove_player(pair.rs, victim);
        held.delete(victim);
      }
      const inputs: Array<PlayerInput | null> = [];
      let earlier: Array<PlayerInput | null | undefined> | undefined;
      for (const p of pair.ts.players) {
        if (r() < 0.06) held.set(p.playerNumber, randomInput(r, true));
        const late = r() < 0.05;
        inputs.push(late ? null : held.get(p.playerNumber)!);
      }
      if (r() < 0.05) earlier = pair.ts.players.map(() => (r() < 0.5 ? randomInput(r, true) : r() < 0.5 ? null : undefined));
      const events = pair.ts.stepAll(FIXED_DT, inputs, earlier);
      hh.step(pair.rs, FIXED_DT, inputs, earlier);
      checks++;
      div = compare(hh, pair, tick);
      if (!div && snapshots) div = compareSnapshot(hh, pair, tsEnc, rsEnc, events, tick);
      if (pair.ts.isGameOver) break;
    }
    return { name, ticks: tick, score: pair.ts.totalScore, gameOver: pair.ts.isGameOver, divergence: div, checks };
  } finally {
    hh.x.snap_free(rsEnc);
    freePair(hh, pair);
  }
}

/**
 * Frame times whose damping exponents (substep * 60) are exactly 0, 1 or 2: zero frames, 1/60, 2/60, 4/60, 6/60 and anything clamped
 * to MAX_FRAME_DT. Inside the equivalence contract: Math.pow is exact there on every engine.
 */
export const POW_FREE_FRAMES = [0, 1 / 60, 2 / 60, 4 / 60, 6 / 60, 0.25];

/**
 * Variable frame times, as the browser client feeds a local game: substeps and clamping. `arbitrary`: any frame time, so the
 * damping exponent takes any value and Math.pow's last bit depends on the platform's pow (outside the contract; reported, not failed).
 */
export function runFrames(hh: Hh, name: string, seed: number, frames: number, arbitrary = false): RunResult {
  const pair = makePair(hh, seed, 'ranked');
  const r = seededRng(seed ^ 0x165667b1);
  let held = randomInput(r, true);
  let div = compare(hh, pair, -1);
  let checks = 0;
  let f = 0;
  try {
    for (; f < frames && !div; f++) {
      if (r() < 0.1) held = randomInput(r, true);
      const dt = arbitrary ? (r() < 0.05 ? r() * 0.4 : r() < 0.1 ? 0 : 1 / 240 + r() * (1 / 20)) : r() < 0.7 ? FIXED_DT : POW_FREE_FRAMES[Math.floor(r() * POW_FREE_FRAMES.length)]!;
      stepPair(hh, pair, dt, [held]);
      checks++;
      div = compare(hh, pair, f);
      if (pair.ts.isGameOver && r() < 0.01) break;
    }
    return { name, ticks: f, score: pair.ts.totalScore, gameOver: pair.ts.isGameOver, divergence: div, checks };
  } finally {
    freePair(hh, pair);
  }
}

/** The online snapshot text (Room.broadcastSnapshot's world, events and each ship's `me`) must be identical byte for byte. */
export function compareSnapshot(hh: Hh, pair: Pair, enc: SnapshotEncoder, rsEnc: number, events: readonly SimEvent[], tick: number): Divergence | null {
  const { ev, ...world } = enc.encodeWorld(pair.ts, (n) => (n * 7) % 8, events);
  const ts = [JSON.stringify(world).slice(1, -1), JSON.stringify(ev), ...pair.ts.players.map((p) => JSON.stringify(p))];
  const rs = hh.snapshot(rsEnc, pair.rs);
  for (let i = 0; i < Math.max(ts.length, rs.length); i++) {
    const a = ts[i] ?? '<missing>';
    const b = rs[i] ?? '<missing>';
    if (a === b) continue;
    let k = 0;
    while (k < a.length && a[k] === b[k]) k++;
    const part = i === 0 ? 'snapshot world' : i === 1 ? 'snapshot events' : `snapshot me[${i - 2}]`;
    return { tick, fields: [{ path: `${part} @${k}`, ts: a.slice(Math.max(0, k - 60), k + 80), rust: b.slice(Math.max(0, k - 60), k + 80) }], tsLines: a.length, rustLines: b.length };
  }
  return null;
}
