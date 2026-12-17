/**
 * How well everything but the local ship is drawn, measured against the truth. A traced offline run (`runSim(..., { trace: true })`)
 * records what player 1 received and when, when it drew, and where every entity really was on every server tick. `replayRemote`
 * plays exactly that delivery through any interpolation strategy and compares each drawn frame with the server's state at the
 * tick it claims to show, so strategies are compared on identical conditions, packet for packet. Interpolation never feeds back
 * into the game (see the isolation test), so replaying a strategy on a trace recorded with another is what that strategy would
 * have drawn. See docs/multiplayer-interpolation.md.
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { SCREEN_HEIGHT, SCREEN_WIDTH } from '../../src/core/constants';
import { UFO_STATS } from '../../src/core/ufo';
import { ENTITY_KINDS, Interpolator, type EntityKind } from '../../src/net/client/interpolation';
import { INTERPOLATION_DELAY_TICKS, ServerClock, SnapshotBuffer } from '../../src/net/client/timeline';
import { SERVER_TICK_RATE, SNAPSHOT_EVERY_TICKS, type SnapshotMessage } from '../../src/net/protocol';
import type { Room } from '../../src/net/server/room';
import { decodeSnapshot, type SnapshotEncoder } from '../../src/net/snapshotCodec';
import type { OnlineGame } from '../../src/net/client/onlineGame';
import { JUMP_TOLERANCE, stats } from '../shared/measure';
import type { SimScenario } from './netsim';

const TICK_MS = 1000 / SERVER_TICK_RATE;
/** Truth is kept from this long before the measured part (ms): what is drawn then is up to a few hundred ms old. */
const TRUTH_MARGIN_MS = 3000;
/**
 * Recovered: no underrun, every ship, asteroid and UFO within this (px) of where a perfectly informed interpolation would draw it
 * (straight between true positions at snapshot ticks), and no jump, for `RECOVERY_HOLD_MS`.
 */
const RECOVERY_PX = JUMP_TOLERANCE;
const RECOVERY_HOLD_MS = 200;
/** After a link returns, the largest jump within this long is its recovery jump (ms). */
const RECOVERY_JUMP_WINDOW_MS = 1000;
/** Drawn more than this behind the baseline's schedule (ticks: 50 ms) is a late frame. */
const LATE_TICKS = 3;
/** A ship whose true position moves more than this in a tick was respawned: not motion. */
const TELEPORT_PX = 150;

/** `[x, y, extra]`: ships' extra is `lives * 2 + respawning`, UFOs' their radius. */
type TruthEntry = [number, number, number];

export interface TruthTick {
  tick: number;
  at: number;
  e: Record<string, TruthEntry>;
}

export interface RemoteTrace {
  scenario: string;
  seed: number;
  warmupMs: number;
  endMs: number;
  /** Player 1's download interruptions (ms from the start of the run). */
  downWindows: Array<[number, number]>;
  /** Snapshot messages as they reached player 1: `[ms, text]`. */
  arrivals: Array<[number, string]>;
  /** Every frame of player 1: `[ms, myShip (-1: none), drawn (0/1), checksum of what was drawn]`. */
  frames: Array<[number, number, number, number]>;
  truth: TruthTick[];
}

const keyOf = (kind: EntityKind, id: number): string => `${kind}:${id}`;

export class TruthRecorder {
  private readonly arrivals: RemoteTrace['arrivals'] = [];
  private readonly frames: RemoteTrace['frames'] = [];
  private readonly truth: TruthTick[] = [];
  private lastTick = -1;

  constructor(
    private readonly warmupMs: number,
    private readonly endMs: number,
  ) {}

  arrival(now: number, text: string): void {
    this.arrivals.push([now, text]);
  }

  /** After every frame of player 1, drawn or not. */
  frame(now: number, online: OnlineGame, drawn: boolean): void {
    const info = online.interpolator.info;
    let sum = 0;
    if (drawn && info?.entities) for (const e of info.entities) sum += e.x + 3 * e.y;
    this.frames.push([now, drawn ? (online.buffer.newest?.me ? (online.myShip ?? -1) : -1) : -1, drawn ? 1 : 0, Math.round(sum * 1000) / 1000]);
  }

  /** After every server tick while a round is on. */
  tick(now: number, room: Room): void {
    const sim = room.sim;
    if (!sim || now < this.warmupMs - TRUTH_MARGIN_MS || room.tickCount === this.lastTick) return;
    this.lastTick = room.tickCount;
    // Lab-only reach into the room, so the truth carries the very ids the client sees, in the encoder's own order.
    const encoder = (room as unknown as { encoder: SnapshotEncoder }).encoder;
    const e: Record<string, TruthEntry> = {};
    const r = (v: number): number => Math.round(v * 100) / 100;
    for (const p of sim.players) e[keyOf('ship', p.playerNumber)] = [r(p.position.x), r(p.position.y), p.lives * 2 + (p.isRespawning ? 1 : 0)];
    for (const a of sim.asteroids) if (a.alive) e[keyOf('asteroid', encoder.idOf(a))] = [r(a.position.x), r(a.position.y), 0];
    for (const s of sim.shots) if (s.alive) e[keyOf('shot', encoder.idOf(s))] = [r(s.position.x), r(s.position.y), 0];
    for (const u of sim.ufos) if (u.alive) e[keyOf('ufo', encoder.idOf(u))] = [r(u.position.x), r(u.position.y), UFO_STATS[u.type].radius];
    for (const s of sim.ufoShots) if (s.alive) e[keyOf('ufoShot', encoder.idOf(s))] = [r(s.position.x), r(s.position.y), 0];
    for (const p of sim.powerups) if (p.alive) e[keyOf('powerup', encoder.idOf(p))] = [r(p.position.x), r(p.position.y), 0];
    this.truth.push({ tick: room.tickCount, at: now, e });
  }

  finish(scenario: SimScenario, seed: number): RemoteTrace {
    const warm = this.warmupMs;
    const downWindows = (scenario.interruptions ?? [])
      .filter((i) => i.dirs.includes('down') && (i.everyone || (i.players ? i.players.includes(0) : true)))
      .map((i): [number, number] => [warm + i.at * 1000, warm + (i.at + i.seconds) * 1000]);
    return { scenario: scenario.name, seed, warmupMs: warm, endMs: this.endMs, downWindows, arrivals: this.arrivals, frames: this.frames, truth: this.truth };
  }
}

export function saveTrace(path: string, trace: RemoteTrace): void {
  writeFileSync(path, gzipSync(JSON.stringify(trace)));
}

export function loadTrace(path: string): RemoteTrace {
  return JSON.parse(gunzipSync(readFileSync(path)).toString('utf8')) as RemoteTrace;
}

// --- replay and measurement -----------------------------------------------------------------------------------------------------

export interface KindSamples {
  /** Entity-frames drawn and measured. */
  frames: number;
  /** Distance from the truth at the tick drawn (px). */
  error: number[];
  /** The same, for entity-frames drawn past the newest snapshot (carried on or held). */
  pastError: number[];
  /**
   * Per entity-frame: how far its movement on screen differed from the movement a perfectly informed interpolation would draw over
   * the same frame (straight between the true positions at snapshot ticks, on a steady clock), px. What happens between two snapshots
   * cannot be known by any strategy, so it is not counted here; it is in `error`.
   */
  motion: number[];
  /**
   * Of those, the jumps: drawn moving more than `JUMP_TOLERANCE` px in a frame, and that far from the informed movement (a
   * teleport, forwards, backwards or sideways). Standing still while the truth moves is not a jump; it is `frozen`.
   */
  jumps: number[];
  /** Entity-frames drawn still (under a tenth of the informed movement) while the truth moved at least 1 px. */
  frozen: number;
  /** Entity-frames where the informed movement was at least 1 px (what `frozen` is a share of). */
  moving: number;
  /** Entity-frames drawn where the truth has nothing (it was already gone, or not yet there). */
  phantoms: number;
  /** Ship-frames drawn in another life than the truth's at that tick (a hit or respawn shown early or late): not position error. */
  otherLife: number;
}

export interface RemoteRun {
  scenario: string;
  strategy: string;
  seed: number;
  seconds: number;
  frames: number;
  /** True server time minus the tick drawn, per frame (ms): what interpolation costs in latency, plus the one-way delay. */
  delayMs: number[];
  /** Frames drawn more than 50 ms behind the baseline's schedule (100 ms behind the server clock as estimated). */
  lateFrames: number;
  /** Frames drawn past the newest snapshot, and how long each such stretch lasted (ms). */
  underrunFrames: number;
  underruns: number[];
  /** Frames where something was carried on, and where something was held. */
  extrapolatingFrames: number;
  holdingFrames: number;
  kinds: Record<EntityKind, KindSamples>;
  /** Per download interruption of player 1: time to recover (ms; 5000 if not within 5 s), and the largest jump within 1 s. */
  recoveryMs: number[];
  recoveryJumpPx: number[];
  /** Per frame: the checksum of what was drawn (compared against the live run's in tests). */
  checksums: number[];
}

const emptyKind = (): KindSamples => ({ frames: 0, error: [], pastError: [], motion: [], jumps: [], frozen: 0, moving: 0, phantoms: 0, otherLife: 0 });

/** The wrapping period of a kind's coordinates, if it wraps. */
function periodOf(kind: EntityKind, entry: TruthEntry): [number, number] | null {
  if (kind === 'ufo') return [SCREEN_WIDTH + 2 * entry[2], SCREEN_HEIGHT + 2 * entry[2]];
  if (kind === 'powerup') return [SCREEN_WIDTH, SCREEN_HEIGHT];
  return null;
}
const shortest = (d: number, period: number | undefined): number => (period === undefined ? d : d > period / 2 ? d - period : d < -period / 2 ? d + period : d);

/** Plays a trace through one interpolation strategy and measures every drawn frame against the truth. */
export function replayRemote(trace: RemoteTrace, strategy: string): RemoteRun {
  const clock = new ServerClock();
  const buffer = new SnapshotBuffer();
  const interpolator = new Interpolator(buffer, clock, strategy);
  interpolator.record = true;
  const truthByTick = new Map(trace.truth.map((t) => [t.tick, t]));
  const kinds = Object.fromEntries(ENTITY_KINDS.map((k) => [k, emptyKind()])) as Record<EntityKind, KindSamples>;
  const run: RemoteRun = {
    scenario: trace.scenario,
    strategy,
    seed: trace.seed,
    seconds: 0,
    frames: 0,
    delayMs: [],
    lateFrames: 0,
    underrunFrames: 0,
    underruns: [],
    extrapolatingFrames: 0,
    holdingFrames: 0,
    kinds,
    recoveryMs: [],
    recoveryJumpPx: [],
    checksums: [],
  };

  /**
   * Where an entity really was at a fractional tick, wrap-aware: between ticks `step` apart (1: every server tick; the snapshot
   * interval: what a perfectly informed interpolation would show). `strict`: null unless both ends exist.
   */
  const truthAt = (key: string, kind: EntityKind, tick: number, step = 1, strict = false): TruthEntry | null => {
    const k0 = Math.floor(tick / step) * step;
    const a = truthByTick.get(k0)?.e[key];
    const b = truthByTick.get(k0 + step)?.e[key];
    if (!a || !b) return strict ? null : (a ?? b ?? null);
    if (kind === 'ship' && a[2] !== b[2]) return strict ? null : b;
    const f = (tick - k0) / step;
    const period = periodOf(kind, b);
    const dx = shortest(b[0] - a[0], period?.[0]);
    const dy = shortest(b[1] - a[1], period?.[1]);
    if (Math.hypot(dx, dy) > TELEPORT_PX) return strict ? null : b;
    return [a[0] + dx * f, a[1] + dy * f, b[2]];
  };

  // The true server tick at a moment of the run.
  let truthIndex = 0;
  const trueTick = (at: number): number | null => {
    const list = trace.truth;
    while (truthIndex + 1 < list.length && (list[truthIndex + 1] as TruthTick).at <= at) truthIndex++;
    const t = list[truthIndex];
    if (!t || t.at > at) return null;
    return t.tick + (at - t.at) / TICK_MS;
  };

  const perFrame: Array<{ at: number; ok: boolean; jump: number }> = [];
  const last = new Map<string, { x: number; y: number; tick: number; at: number; frame: number; epoch: number | undefined }>();
  let underrunSince: number | null = null;
  let previousAt: number | null = null;
  let measured = 0;
  let next = 0;
  for (const [at, my, drawn] of trace.frames) {
    while (next < trace.arrivals.length && (trace.arrivals[next] as [number, string])[0] <= at) {
      const [when, text] = trace.arrivals[next++] as [number, string];
      // As `OnlineGame` does with a snapshot.
      const snap = decodeSnapshot(JSON.parse(text) as SnapshotMessage);
      const newest = buffer.newest;
      if (newest && newest.round !== snap.round) {
        buffer.clear();
        interpolator.reset();
      }
      clock.observe(snap.tick, when);
      interpolator.observe(snap.tick, when);
      buffer.push(snap);
    }
    if (!drawn) {
      interpolator.renderTick(at);
      continue;
    }
    const world = interpolator.render(at, my < 0 ? null : my);
    const info = interpolator.info;
    let sum = 0;
    if (world && info?.entities) for (const e of info.entities) sum += e.x + 3 * e.y;
    run.checksums.push(Math.round(sum * 1000) / 1000);
    const now = trueTick(at);
    if (!world || !info?.entities || at < trace.warmupMs || at > trace.endMs || now === null) {
      previousAt = null;
      continue;
    }
    measured++;
    run.frames++;
    if (previousAt !== null) run.seconds += (at - previousAt) / 1000;
    previousAt = at;
    const tick = info.renderTick;
    run.delayMs.push(((now - tick) * 1000) / SERVER_TICK_RATE);
    // The baseline draws 6 ticks behind the client's estimate of the server tick (which trails the truth by the fastest one-way delay).
    if (clock.serverTick(at) - INTERPOLATION_DELAY_TICKS - tick > LATE_TICKS) run.lateFrames++;
    if (info.beyondTicks > 0) {
      run.underrunFrames++;
      underrunSince ??= at;
    } else if (underrunSince !== null) {
      run.underruns.push(at - underrunSince);
      underrunSince = null;
    }
    if (info.extrapolating) run.extrapolatingFrames++;
    if (info.holding) run.holdingFrames++;

    let worst = 0;
    let jumpHere = 0;
    for (const e of info.entities) {
      const key = keyOf(e.kind, e.id);
      const k = kinds[e.kind];
      const truth = truthAt(key, e.kind, tick);
      const before = last.get(key);
      last.set(key, { x: e.x, y: e.y, tick, at, frame: measured, epoch: e.epoch });
      if (!truth || (e.kind === 'ship' && truth[2] < 2)) {
        if (!truth) k.phantoms++;
        continue;
      }
      if (e.kind === 'ship' && e.epoch !== undefined && e.epoch !== truth[2]) {
        k.otherLife++;
        continue;
      }
      k.frames++;
      const period = periodOf(e.kind, truth);
      const error = Math.hypot(shortest(e.x - truth[0], period?.[0]), shortest(e.y - truth[1], period?.[1]));
      k.error.push(error);
      if (e.mode !== 'interp') k.pastError.push(error);
      if (e.kind === 'ship' || e.kind === 'asteroid' || e.kind === 'ufo') {
        const informed = truthAt(key, e.kind, tick, SNAPSHOT_EVERY_TICKS, true);
        if (informed) worst = Math.max(worst, Math.hypot(shortest(e.x - informed[0], period?.[0]), shortest(e.y - informed[1], period?.[1])));
      }
      // Motion: what was drawn this frame against what a perfectly informed interpolation would draw over the same span of a
      // steady clock.
      // A respawn drawn is meant to be seen: not motion.
      if (before && before.frame === measured - 1 && before.epoch === e.epoch) {
        const ideal = before.tick + ((at - before.at) * SERVER_TICK_RATE) / 1000;
        const a = truthAt(key, e.kind, before.tick, SNAPSHOT_EVERY_TICKS, true);
        const b = truthAt(key, e.kind, ideal, SNAPSHOT_EVERY_TICKS, true);
        if (a && b && (e.kind !== 'ship' || a[2] === b[2])) {
          const tx = shortest(b[0] - a[0], period?.[0]);
          const ty = shortest(b[1] - a[1], period?.[1]);
          if (Math.hypot(tx, ty) <= TELEPORT_PX) {
            const dx = shortest(e.x - before.x, period?.[0]);
            const dy = shortest(e.y - before.y, period?.[1]);
            const motion = Math.hypot(dx - tx, dy - ty);
            const drawnStep = Math.hypot(dx, dy);
            const informedStep = Math.hypot(tx, ty);
            k.motion.push(motion);
            if (informedStep >= 1) {
              k.moving++;
              if (drawnStep < informedStep / 10) k.frozen++;
            }
            if (motion > JUMP_TOLERANCE && drawnStep > JUMP_TOLERANCE) {
              k.jumps.push(motion);
              jumpHere = Math.max(jumpHere, motion);
            }
          }
        }
      }
    }
    perFrame.push({ at, ok: info.beyondTicks <= 0 && worst < RECOVERY_PX && jumpHere === 0, jump: jumpHere });
  }
  if (underrunSince !== null && previousAt !== null) run.underruns.push(previousAt - underrunSince);

  for (const [, back] of trace.downWindows) {
    const after = perFrame.filter((f) => f.at >= back && f.at <= back + 5000);
    let recovered = 5000;
    for (let i = 0; i < after.length; i++) {
      const start = after[i] as (typeof after)[number];
      if (!start.ok) continue;
      let holds = true;
      for (let j = i; j < after.length && (after[j] as (typeof after)[number]).at <= start.at + RECOVERY_HOLD_MS; j++) {
        if (!(after[j] as (typeof after)[number]).ok) {
          holds = false;
          break;
        }
      }
      if (holds) {
        recovered = Math.round(start.at - back);
        break;
      }
    }
    run.recoveryMs.push(recovered);
    run.recoveryJumpPx.push(Math.max(0, ...after.filter((f) => f.at <= back + RECOVERY_JUMP_WINDOW_MS).map((f) => f.jump)));
  }
  return run;
}

// --- pooled figures -------------------------------------------------------------------------------------------------------------

export interface KindFigures {
  entityFrames: number;
  errorP50: number | null;
  errorP95: number | null;
  errorP99: number | null;
  errorMax: number | null;
  pastErrorP95: number | null;
  pastErrorMax: number | null;
  motionP95: number | null;
  motionP99: number | null;
  jumpsPerMin: number;
  jumpMax: number;
  frozenPct: number;
  phantomPct: number;
}

/** Every run of one strategy in one scenario, samples pooled across seeds: percentiles of all samples, maxima the largest of any run. */
export interface RemoteFigures {
  scenario: string;
  strategy: string;
  runs: number;
  seconds: number;
  delayP50Ms: number | null;
  delayP95Ms: number | null;
  delayMaxMs: number | null;
  /** Frames drawn more than 50 ms later than the baseline would (its 100 ms plus the link's least one-way delay). */
  lateFramePct: number;
  underrunPct: number;
  underrunsPerMin: number;
  longestUnderrunMs: number;
  extrapolatingPct: number;
  holdingPct: number;
  kinds: Record<EntityKind, KindFigures>;
  recoveryMs: number[];
  recoveryMaxMs: number | null;
  recoveryJumpMaxPx: number | null;
}

const round = (v: number | null | undefined, places = 1): number | null => (v === null || v === undefined ? null : Math.round(v * 10 ** places) / 10 ** places);
const maxOf = (list: readonly number[]): number => list.reduce((m, v) => (v > m ? v : m), 0);

export function poolRemote(runs: readonly RemoteRun[]): RemoteFigures {
  const first = runs[0] as RemoteRun;
  const seconds = runs.reduce((s, r) => s + r.seconds, 0);
  const frames = runs.reduce((s, r) => s + r.frames, 0);
  const minutes = seconds / 60;
  const all = (pick: (r: RemoteRun) => number[]): number[] => {
    const out: number[] = [];
    for (const r of runs) for (const v of pick(r)) out.push(v);
    return out;
  };
  const delay = stats(all((r) => r.delayMs));
  const lateFrames = runs.reduce((s, r) => s + r.lateFrames, 0);
  const kinds = {} as Record<EntityKind, KindFigures>;
  for (const kind of ENTITY_KINDS) {
    const error = stats(all((r) => r.kinds[kind].error));
    const past = stats(all((r) => r.kinds[kind].pastError));
    const motion = stats(all((r) => r.kinds[kind].motion));
    const jumps = all((r) => r.kinds[kind].jumps);
    const entityFrames = runs.reduce((s, r) => s + r.kinds[kind].frames, 0);
    const phantoms = runs.reduce((s, r) => s + r.kinds[kind].phantoms, 0);
    kinds[kind] = {
      entityFrames,
      errorP50: round(error?.p50),
      errorP95: round(error?.p95),
      errorP99: round(error?.p99),
      errorMax: round(error?.max),
      pastErrorP95: round(past?.p95),
      pastErrorMax: round(past?.max),
      motionP95: round(motion?.p95, 2),
      motionP99: round(motion?.p99, 2),
      jumpsPerMin: round(minutes > 0 ? jumps.length / minutes : 0) ?? 0,
      jumpMax: round(maxOf(jumps)) ?? 0,
      frozenPct: round(runs.reduce((s, r) => s + r.kinds[kind].moving, 0) ? (100 * runs.reduce((s, r) => s + r.kinds[kind].frozen, 0)) / runs.reduce((s, r) => s + r.kinds[kind].moving, 0) : 0, 2) ?? 0,
      phantomPct: round(entityFrames + phantoms > 0 ? (100 * phantoms) / (entityFrames + phantoms) : 0, 2) ?? 0,
    };
  }
  const recoveryMs = all((r) => r.recoveryMs);
  const underruns = all((r) => r.underruns);
  return {
    scenario: first.scenario,
    strategy: first.strategy,
    runs: runs.length,
    seconds: round(seconds) ?? 0,
    delayP50Ms: round(delay?.p50, 0),
    delayP95Ms: round(delay?.p95, 0),
    delayMaxMs: round(delay?.max, 0),
    lateFramePct: round(frames ? (100 * lateFrames) / frames : 0, 2) ?? 0,
    underrunPct: round(frames ? (100 * runs.reduce((s, r) => s + r.underrunFrames, 0)) / frames : 0, 2) ?? 0,
    underrunsPerMin: round(minutes > 0 ? underruns.length / minutes : 0) ?? 0,
    longestUnderrunMs: Math.round(maxOf(underruns)),
    extrapolatingPct: round(frames ? (100 * runs.reduce((s, r) => s + r.extrapolatingFrames, 0)) / frames : 0, 2) ?? 0,
    holdingPct: round(frames ? (100 * runs.reduce((s, r) => s + r.holdingFrames, 0)) / frames : 0, 2) ?? 0,
    kinds,
    recoveryMs,
    recoveryMaxMs: recoveryMs.length ? maxOf(recoveryMs) : null,
    recoveryJumpMaxPx: recoveryMs.length ? round(maxOf(all((r) => r.recoveryJumpPx))) : null,
  };
}

const cell = (v: number | null | undefined, places = 1): string => (v === null || v === undefined ? '–' : v.toFixed(places));

/** The tables of one scenario: timing and recovery, then each kind's accuracy and smoothness. */
export function remoteMarkdown(title: string, figures: readonly RemoteFigures[], seeds: readonly number[]): string {
  const lines = [`## ${title}`, ''];
  const hasRecovery = figures.some((f) => f.recoveryMs.length > 0);
  lines.push(
    `| strategy | delay p50 / p95 / max ms | late % | underrun % | underruns /min | longest underrun ms | carried on % | held % |${hasRecovery ? ' recovery max ms | recovery jump max px |' : ''}`,
    `|---|---:|---:|---:|---:|---:|---:|---:|${hasRecovery ? '---:|---:|' : ''}`,
  );
  for (const f of figures) {
    lines.push(
      `| ${f.strategy} | ${cell(f.delayP50Ms, 0)} / ${cell(f.delayP95Ms, 0)} / ${cell(f.delayMaxMs, 0)} | ${cell(f.lateFramePct, 1)} | ${cell(f.underrunPct, 2)} | ${cell(f.underrunsPerMin)} | ${f.longestUnderrunMs} | ${cell(f.extrapolatingPct, 1)} | ${cell(f.holdingPct, 1)} |${
        hasRecovery ? ` ${cell(f.recoveryMaxMs, 0)} | ${cell(f.recoveryJumpMaxPx, 0)} |` : ''
      }`,
    );
  }
  const shown = ENTITY_KINDS.filter((k) => figures.some((f) => f.kinds[k].entityFrames > 0));
  lines.push(
    '',
    `Error against the truth at the tick drawn, px: p95 / max (pooled over seeds ${seeds.join(', ')}); jumps a minute (largest, px); frozen: share of moving entity-frames drawn still; motion error p99 px.`,
    '',
  );
  lines.push(`| strategy | ${shown.map((k) => `${k} err p95 / max | ${k} jumps /min (max) | ${k} frozen % | ${k} motion p99`).join(' | ')} |`, `|---|${shown.map(() => '---:|---:|---:|---:').join('|')}|`);
  for (const f of figures) {
    lines.push(
      `| ${f.strategy} | ${shown
        .map((k) => {
          const x = f.kinds[k];
          return `${cell(x.errorP95)} / ${cell(x.errorMax, 0)} | ${cell(x.jumpsPerMin)} (${cell(x.jumpMax, 0)}) | ${cell(x.frozenPct, 1)} | ${cell(x.motionP99, 2)}`;
        })
        .join(' | ')} |`,
    );
  }
  return lines.join('\n');
}
