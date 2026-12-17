/**
 * Where everything but the local ship is drawn: other ships, asteroids, shots, UFOs, their shots and power-ups. The client draws
 * them a little in the past, between two snapshots it already has (interpolation), and, when the next snapshot is late, a little
 * beyond the newest (bounded extrapolation). `fixed` is the original algorithm, kept as the baseline the network lab compares
 * against; see docs/multiplayer-interpolation.md for the strategies and the measurements behind the default.
 *
 * Nothing here writes anything but its own drawing state. The snapshots, the server clock and the local prediction are only read,
 * so no strategy can change what the server decides: it changes where things are drawn, never where they are.
 */
import { SCREEN_HEIGHT, SCREEN_WIDTH } from '../../core/constants';
import { UFO_STATS } from '../../core/ufo';
import { SERVER_TICK_RATE, SHIP_RESPAWNING, SNAPSHOT_EVERY_TICKS } from '../protocol';
import type { DecodedSnapshot, NetAsteroid, NetMover, NetPowerUp, NetShip, NetShot, NetUfo } from '../snapshotCodec';
import { INTERPOLATION_DELAY_TICKS, lerp, lerpAngle, type Bracket, type ServerClock, type SnapshotBuffer } from './timeline';

export const ENTITY_KINDS = ['ship', 'asteroid', 'shot', 'ufo', 'ufoShot', 'powerup'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];
type PerKind<T> = Record<EntityKind, T>;

export interface InterpolationStrategy {
  /**
   * `fixed`: drawn `INTERPOLATION_DELAY_TICKS` behind the estimated server tick, following every step of that estimate.
   * `adaptive`: the delay follows the link. It covers the lateness of recent snapshots (their `quantile`, plus one snapshot interval
   * and `marginTicks`), between `minDelayTicks` and `maxDelayTicks`, and changes by slowing or hurrying the drawn clock by a few
   * per cent, never by a step. Snapshots that arrive in the backlog of a silence longer than the largest delay are not counted:
   * no delay could have covered them.
   */
  delay: 'fixed' | 'adaptive';
  minDelayTicks: number;
  maxDelayTicks: number;
  quantile: number;
  marginTicks: number;
  /**
   * Adaptive clock only. `null`: the drawn clock runs on past the newest snapshot when the next is late (and the extrapolation
   * bounds decide what moves). A number: it goes at most this many ticks past the newest and then waits for the next, so the delay
   * stretches instead of anything being drawn where it was not; the extra delay is then worked off by running up to `hurry` faster
   * than real time. A wait longer than `resyncTicks` is not worked off: the clock is set to the wanted delay at once.
   */
  waitBeyondTicks: number | null;
  /** How much faster than real time the adaptive clock may run to shorten the delay (0.05: 5 %). */
  hurry: number;
  /** How much slower than real time it may run to lengthen the delay (0.1: 10 %). */
  slow: number;
  resyncTicks: number;
  /** How long past the newest snapshot each kind is carried on along its last motion (ms); after that it is held. 0: held at once. */
  extrapolateMs: PerKind<number>;
  /**
   * `linear`: straight between two snapshots. `hermite`: a curve through four, with each snapshot's velocity (from its neighbours,
   * or the velocity the snapshot carries for shots), so a steady turn or an easing UFO is followed rather than cut short.
   */
  curve: PerKind<'linear' | 'hermite'>;
  /**
   * `legacy`: the original rules. A move over 150 px between snapshots is drawn at once; anything new appears where the later
   * snapshot has it. `aware`: UFOs and power-ups that wrap round the screen are slid the short way across the edge, a ship that
   * lost a life or respawned is drawn at once whatever the distance, and a new shot starts on its own path at the time drawn
   * instead of a snapshot ahead.
   */
  tracking: 'legacy' | 'aware';
  /**
   * When newer snapshots move something that was drawn past the newest snapshot, the difference is faded out with this half-life
   * (ms) instead of being drawn at once. 0: never. Only what was extrapolated or held is ever smoothed, and the offset is never
   * larger than `smoothingSnapPx` (beyond that the entity is moved at once).
   */
  smoothingMs: number;
  smoothingSnapPx: number;
  /**
   * Per kind, 0: off. Otherwise an entity of this kind is never drawn past the newest snapshot: when the next is late it waits
   * there, and once snapshots arrive it plays the path it really flew at up to (1 + this) times speed until it is back on the
   * common clock, so it is never anywhere it was not and never jumps. A wait over `catchUpMaxMs` is not made up: the entity is
   * drawn with everything else (a jump). The same as the server does with a late player's commands, seen from the other side.
   */
  catchUp: PerKind<number>;
  catchUpMaxMs: number;
}

const kinds = <T>(value: T): PerKind<T> => ({ ship: value, asteroid: value, shot: value, ufo: value, ufoShot: value, powerup: value });

const FIXED: InterpolationStrategy = {
  delay: 'fixed',
  minDelayTicks: INTERPOLATION_DELAY_TICKS,
  maxDelayTicks: INTERPOLATION_DELAY_TICKS,
  quantile: 0.95,
  marginTicks: 1,
  waitBeyondTicks: null,
  hurry: 0.05,
  slow: 0.1,
  resyncTicks: 30,
  extrapolateMs: kinds(0),
  curve: kinds('linear'),
  tracking: 'legacy',
  smoothingMs: 0,
  smoothingSnapPx: 120,
  catchUp: kinds(0),
  catchUpMaxMs: 1000,
};

export const INTERPOLATION_STRATEGIES = {
  /** The original: 100 ms behind, straight lines, held at the newest snapshot when the next is late. The lab's baseline. */
  fixed: FIXED,
  /** `fixed`, with the delay following the link (never below the original 100 ms). */
  adaptive: { ...FIXED, delay: 'adaptive', maxDelayTicks: 15 },
  /** `fixed`, with everything carried on along its last motion for up to 250 ms when the next snapshot is late. */
  extrapolate: { ...FIXED, extrapolateMs: kinds(250) },
  /** `fixed`, with velocity-aware curves and the `aware` handling of wrapping, respawns and new shots. */
  velocity: { ...FIXED, curve: { ...kinds('hermite'), shot: 'linear', ufoShot: 'linear' }, tracking: 'aware' },
  /** `extrapolate` with the correction faded out when newer snapshots arrive. */
  smooth: { ...FIXED, extrapolateMs: kinds(250), smoothingMs: 60 },
  /**
   * The 100 ms delay, but the drawn clock waits at the newest snapshot instead of running past it, and then catches up by running
   * up to 25 % fast: nothing is drawn where it was not, and a late snapshot costs delay instead of a jump (up to half a second).
   */
  elastic: { ...FIXED, delay: 'adaptive', waitBeyondTicks: 0, hurry: 0.25 },
  /**
   * The recommended production setting (see docs/multiplayer-interpolation.md). Each kind treated as its motion allows:
   * - adaptive delay: never below the original 100 ms, up to 250 ms when snapshots arrive late or unevenly, lengthened by running
   *   up to 25 % slow (a link that suddenly worsens is caught up with in about a second) and shortened by running up to 5 % fast;
   * - carried on past the newest snapshot for as long as its motion is predictable: asteroids, shots and power-ups (straight, steady)
   *   1 s, UFOs (eased turns) 0.5 s, ships (no inertia: they stop, turn and, under the `catchup` input policy, hurry at once) 0.1 s;
   * - straight lines (curves measured no better), `aware` handling of wrapping, respawns and new shots;
   * - the correction when newer snapshots arrive faded out (half-life 60 ms) unless it is over 250 px, which is drawn at once.
   */
  hybrid: {
    ...FIXED,
    delay: 'adaptive',
    maxDelayTicks: 15,
    extrapolateMs: { ship: 100, asteroid: 1000, shot: 1000, ufo: 500, ufoShot: 1000, powerup: 1000 },
    slow: 0.25,
    tracking: 'aware',
    smoothingMs: 60,
    smoothingSnapPx: 250,
  },
  /**
   * `hybrid`, but a remote ship is never carried past its newest snapshot: it waits there, then replays the path it flew at 1.5x
   * speed until it is back in step (up to 1 s behind; longer is drawn at once). No ship jumps after a short late spell, but for up
   * to twice the spell a ship is drawn behind its own shots and collisions. Not recommended; kept to compare.
   */
  lagged: {
    ...FIXED,
    delay: 'adaptive',
    maxDelayTicks: 15,
    extrapolateMs: { ship: 100, asteroid: 1000, shot: 1000, ufo: 500, ufoShot: 1000, powerup: 1000 },
    slow: 0.25,
    tracking: 'aware',
    smoothingMs: 60,
    smoothingSnapPx: 250,
    catchUp: { ...kinds(0), ship: 0.5 },
  },
} as const satisfies Record<string, InterpolationStrategy>;

export type InterpolationStrategyName = keyof typeof INTERPOLATION_STRATEGIES;
export const INTERPOLATION_STRATEGY_NAMES = Object.keys(INTERPOLATION_STRATEGIES) as InterpolationStrategyName[];
/** What the game draws with. `fixed` is the original, kept as the baseline. */
export const DEFAULT_INTERPOLATION: InterpolationStrategyName = 'hybrid';
export const isInterpolationStrategy = (name: string): name is InterpolationStrategyName => name in INTERPOLATION_STRATEGIES;

/**
 * A strategy by name, or a name with numeric settings changed, for the lab's sweeps: `hybrid:ship=0,asteroid=300,smoothingMs=0`.
 * A kind's name sets its extrapolation (ms); `curve.<kind>=hermite|linear`, and any top-level field by its own name.
 */
export function resolveInterpolation(spec: string): InterpolationStrategy {
  const [name = '', settings] = spec.split(':');
  if (!isInterpolationStrategy(name)) throw new Error(`no interpolation strategy "${name}" (${INTERPOLATION_STRATEGY_NAMES.join(', ')})`);
  const base = INTERPOLATION_STRATEGIES[name] as InterpolationStrategy;
  const out: InterpolationStrategy = { ...base, extrapolateMs: { ...base.extrapolateMs }, curve: { ...base.curve }, catchUp: { ...base.catchUp } };
  for (const pair of settings ? settings.split(',') : []) {
    const [key = '', raw = ''] = pair.split('=');
    if ((ENTITY_KINDS as readonly string[]).includes(key)) out.extrapolateMs[key as EntityKind] = Number(raw);
    else if (key === 'all') for (const k of ENTITY_KINDS) out.extrapolateMs[k] = Number(raw);
    else if (key.startsWith('catchUp.') && (ENTITY_KINDS as readonly string[]).includes(key.slice(8)) && Number.isFinite(Number(raw))) out.catchUp[key.slice(8) as EntityKind] = Number(raw);
    else if (key.startsWith('curve.') && (ENTITY_KINDS as readonly string[]).includes(key.slice(6)) && (raw === 'linear' || raw === 'hermite')) out.curve[key.slice(6) as EntityKind] = raw;
    else if (key === 'delay' && (raw === 'fixed' || raw === 'adaptive')) out.delay = raw;
    else if (key === 'tracking' && (raw === 'legacy' || raw === 'aware')) out.tracking = raw;
    else if (key === 'waitBeyondTicks') out.waitBeyondTicks = raw === 'null' ? null : Number(raw);
    else if (['minDelayTicks', 'maxDelayTicks', 'quantile', 'marginTicks', 'hurry', 'slow', 'resyncTicks', 'smoothingMs', 'smoothingSnapPx', 'catchUpMaxMs'].includes(key) && Number.isFinite(Number(raw))) {
      (out as unknown as Record<string, number>)[key] = Number(raw);
    } else throw new Error(`interpolation setting "${pair}" not understood`);
  }
  return out;
}

// --- the delay ----------------------------------------------------------------------------------------------------------------

/** Lateness samples kept (three seconds of snapshots). */
const LATENESS_WINDOW = 90;
/** The delay only starts to be shortened once it is this much (ticks) above what is wanted, so it does not breathe with every sample. */
const SHORTEN_HYSTERESIS = 1;
/** Arrivals this close together (ms) after a long silence are its backlog. */
const BACKLOG_GAP_MS = 8;

/** How late snapshots arrive, relative to the least-delayed one: what an adaptive delay must cover. */
export class LatenessMeter {
  private readonly samples: number[] = [];
  private lastArrival: number | null = null;
  private backlog = false;

  constructor(private readonly ignoreAfterSilenceMs: number) {}

  observe(tick: number, nowMs: number, clock: ServerClock): void {
    const gap = this.lastArrival === null ? 0 : nowMs - this.lastArrival;
    this.lastArrival = nowMs;
    if (gap > this.ignoreAfterSilenceMs) this.backlog = true;
    else if (this.backlog && gap >= BACKLOG_GAP_MS) this.backlog = false;
    if (this.backlog) return;
    this.samples.push(Math.max(0, clock.serverTick(nowMs) - tick));
    if (this.samples.length > LATENESS_WINDOW) this.samples.shift();
  }

  quantile(q: number): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] as number;
  }

  reset(): void {
    this.samples.length = 0;
    this.lastArrival = null;
    this.backlog = false;
  }
}

/** The adaptive render clock: follows the server clock at a varying delay, changing speed by a few per cent instead of jumping. */
class RenderClock {
  private tick: number | null = null;
  private at = 0;
  /** Shortening the delay: once begun (over a tick too long), carried on down to the delay wanted, not to within the tick. */
  private shortening = false;

  /**
   * `limit`: the latest tick that may be drawn (the newest snapshot plus what the strategy allows past it), or null. Further than
   * `resync` ticks from the wanted delay the clock is set, not slewed: a new round, a resumed connection, a long silence.
   */
  advance(nowMs: number, serverTick: number, wantedDelay: number, limit: number | null, hurry: number, slow: number, resync: number): number {
    if (this.tick === null) {
      this.tick = limit === null ? serverTick - wantedDelay : Math.min(limit, serverTick - wantedDelay);
      this.at = nowMs;
      return this.tick;
    }
    const elapsed = Math.max(0, ((nowMs - this.at) * SERVER_TICK_RATE) / 1000);
    this.at = nowMs;
    let tick = this.tick + elapsed;
    const delay = serverTick - tick;
    if (Math.abs(delay - wantedDelay) > resync) tick = serverTick - wantedDelay;
    else if (delay < wantedDelay) tick -= Math.min(wantedDelay - delay, elapsed * slow);
    else {
      if (delay > wantedDelay + SHORTEN_HYSTERESIS) this.shortening = true;
      if (this.shortening) tick += Math.min(Math.max(0, delay - wantedDelay), elapsed * hurry);
      if (serverTick - tick <= wantedDelay + 0.01) this.shortening = false;
    }
    if (limit !== null && tick > limit) tick = Math.max(this.tick, limit);
    this.tick = tick;
    return tick;
  }

  reset(): void {
    this.tick = null;
    this.shortening = false;
  }
}

// --- what is drawn --------------------------------------------------------------------------------------------------------------

/**
 * `interp`: between two snapshots. `extrap`: carried on past the newest. `held`: past the newest, not moving (beyond its bound).
 * `behind`: on its own path, but drawn later than everything else (`catchUp`: waiting for, or catching up after, a late snapshot).
 */
export type PlacementMode = 'interp' | 'extrap' | 'held' | 'behind';

export interface RenderedEntity {
  kind: EntityKind;
  /** Asteroid, shot, UFO and power-up ids; ships' player numbers. */
  id: number;
  x: number;
  y: number;
  mode: PlacementMode;
  /** Smoothing offset included in x/y (px). */
  offsetPx: number;
  /** Ships: `lives * 2 + respawning` of the snapshot drawn from (a change is a respawn or a hit, not motion). */
  epoch?: number;
  /** How far behind the common clock it is drawn (ms; `catchUp`). */
  lagMs: number;
}

export interface RemoteShip extends NetShip {
  drawX: number;
  drawY: number;
}

export interface RemoteWorld {
  /** The snapshot the drawn attributes come from (`to` of the bracket, the newest when past it). */
  to: DecodedSnapshot;
  ships: RemoteShip[];
  asteroids: Array<NetAsteroid>;
  /** Everyone's shots but the local ship's (those are drawn by the prediction). */
  shots: NetShot[];
  ufos: NetUfo[];
  ufoShots: NetMover[];
  powerups: NetPowerUp[];
}

/** What the interpolation did in the last frame: for the lab, the overlay and tests. */
export interface RemoteRenderInfo {
  renderTick: number;
  /** Ticks between the estimated server tick and the drawn one, and what the strategy wanted. */
  delayTicks: number;
  targetDelayTicks: number;
  newestTick: number;
  /** How far the drawn tick is past the newest snapshot (ticks, 0 when within). Over 0 is an underrun. */
  beyondTicks: number;
  /** Something was drawn carried on past the newest snapshot, or held. */
  extrapolating: boolean;
  holding: boolean;
  /** The largest smoothing offset drawn (px), and the largest `catchUp` lag (ms). */
  smoothingPx: number;
  lagMs: number;
  /** Every remote entity drawn, when `record` is on. */
  entities: RenderedEntity[] | null;
}

/** One entity in a snapshot, as interpolation sees it. */
interface Point {
  x: number;
  y: number;
  /** Known velocity in px per tick (shots), else undefined. */
  vx?: number;
  vy?: number;
  /** Ships: a change here (a life lost, a respawn) is never slid across. */
  epoch?: number;
  /** Ships' rotation. */
  r?: number;
  /** Wrapping period and the low edge of the domain, for UFOs and power-ups. */
  wrap?: { px: number; py: number; lo: number; loY: number };
}

type Table = Map<number, Point>;
const TELEPORT_DISTANCE = 150;
const TICKS_PER_MS = SERVER_TICK_RATE / 1000;

const ufoWrap = (u: NetUfo): Point['wrap'] => {
  const r = UFO_STATS[u.type].radius;
  return { px: SCREEN_WIDTH + 2 * r, py: SCREEN_HEIGHT + 2 * r, lo: -r, loY: -r };
};
const POWERUP_WRAP: Point['wrap'] = { px: SCREEN_WIDTH, py: SCREEN_HEIGHT, lo: 0, loY: 0 };

function tableOf(kind: EntityKind, snap: DecodedSnapshot): Table {
  const t: Table = new Map();
  switch (kind) {
    case 'ship':
      for (const s of snap.ships) t.set(s.playerNumber, { x: s.x, y: s.y, r: s.rotation, epoch: s.lives * 2 + ((s.flags & SHIP_RESPAWNING) !== 0 ? 1 : 0) });
      break;
    case 'asteroid':
      for (const a of snap.asteroids) t.set(a.id, { x: a.x, y: a.y });
      break;
    case 'shot':
      for (const s of snap.shots) t.set(s.id, { x: s.x, y: s.y, vx: s.vx / SERVER_TICK_RATE, vy: s.vy / SERVER_TICK_RATE });
      break;
    case 'ufo':
      for (const u of snap.ufos) t.set(u.id, { x: u.x, y: u.y, wrap: ufoWrap(u) });
      break;
    case 'ufoShot':
      for (const s of snap.ufoShots) t.set(s.id, { x: s.x, y: s.y, vx: s.vx / SERVER_TICK_RATE, vy: s.vy / SERVER_TICK_RATE });
      break;
    case 'powerup':
      for (const p of snap.powerups) t.set(p.id, { x: p.x, y: p.y, wrap: POWERUP_WRAP });
      break;
  }
  return t;
}

/** The short way from a to b along one axis of a wrapping domain. */
const shortest = (d: number, period: number | undefined): number => {
  if (!period) return d;
  if (d > period / 2) return d - period;
  if (d < -period / 2) return d + period;
  return d;
};
const into = (v: number, lo: number, period: number): number => ((((v - lo) % period) + period) % period) + lo;

interface Placed {
  x: number;
  y: number;
  mode: PlacementMode;
  epoch?: number;
  /** Ships: the rotation to draw (turned with the position when slid between two snapshots, else the snapshot's). */
  rotation?: number;
  wrap?: Point['wrap'];
  lag?: number;
}

/** Remote entities, placed for one frame by one strategy. */
export class Interpolator {
  strategy: InterpolationStrategy;
  strategyName: string;
  /** Collect every drawn entity in `info.entities` (the lab). */
  record = false;
  info: RemoteRenderInfo | null = null;
  /** The bracket the last frame was drawn from. */
  bracket: Bracket | null = null;

  private readonly lateness: LatenessMeter;
  private readonly renderClock = new RenderClock();
  private lastNow: number | null = null;
  private lastTick = 0;
  private readonly tables = new WeakMap<DecodedSnapshot, Partial<Record<EntityKind, Table>>>();
  /** Smoothing: the offsets being faded out, and what was last placed (before smoothing), when, and against which newest snapshot. */
  private readonly offsets = new Map<string, { x: number; y: number }>();
  /** `catchUp`: how far behind the common clock each waiting or catching-up entity is (ticks), and the life it was in. */
  private readonly lags = new Map<string, { lag: number; epoch: number | undefined }>();
  private lastPlaced = new Map<string, Placed>();
  private lastPlacedTick: number | null = null;
  private lastNewest: DecodedSnapshot | null = null;
  private lastFrameAt: number | null = null;

  constructor(
    private readonly buffer: SnapshotBuffer,
    private readonly clock: ServerClock,
    name: InterpolationStrategyName | string = DEFAULT_INTERPOLATION,
  ) {
    this.strategy = resolveInterpolation(name);
    this.strategyName = name;
    this.lateness = new LatenessMeter((this.strategy.maxDelayTicks * 1000) / SERVER_TICK_RATE);
  }

  setStrategy(name: InterpolationStrategyName | string): void {
    const next = resolveInterpolation(name);
    this.strategyName = name;
    this.strategy = next;
    (this.lateness as unknown as { ignoreAfterSilenceMs: number }).ignoreAfterSilenceMs = (next.maxDelayTicks * 1000) / SERVER_TICK_RATE;
    this.renderClock.reset();
    this.clearSmoothing();
  }

  /** Every snapshot, as it arrives (after the server clock has seen it). */
  observe(tick: number, nowMs: number): void {
    this.lateness.observe(tick, nowMs, this.clock);
  }

  reset(): void {
    this.lateness.reset();
    this.renderClock.reset();
    this.lastNow = null;
    this.clearSmoothing();
  }

  private clearSmoothing(): void {
    this.offsets.clear();
    this.lags.clear();
    this.lastPlaced = new Map();
    this.lastPlacedTick = null;
    this.lastNewest = null;
    this.lastFrameAt = null;
  }

  /** What the adaptive delay wants now (ticks). */
  targetDelay(): number {
    const s = this.strategy;
    if (s.delay === 'fixed') return INTERPOLATION_DELAY_TICKS;
    const wanted = SNAPSHOT_EVERY_TICKS + this.lateness.quantile(s.quantile) + s.marginTicks;
    return Math.min(s.maxDelayTicks, Math.max(s.minDelayTicks, wanted));
  }

  /** The tick drawn at `nowMs`. Calling it twice in one frame gives the same answer. */
  renderTick(nowMs: number): number {
    if (this.strategy.delay === 'fixed') return this.clock.serverTick(nowMs) - INTERPOLATION_DELAY_TICKS;
    if (this.lastNow !== null && nowMs <= this.lastNow) return this.lastTick;
    this.lastNow = nowMs;
    const s = this.strategy;
    const newest = this.buffer.newest;
    const limit = s.waitBeyondTicks === null || !newest ? null : newest.tick + s.waitBeyondTicks;
    this.lastTick = this.renderClock.advance(nowMs, this.clock.serverTick(nowMs), this.targetDelay(), limit, s.hurry, s.slow, s.resyncTicks);
    return this.lastTick;
  }

  private table(kind: EntityKind, snap: DecodedSnapshot): Table {
    let cached = this.tables.get(snap);
    if (!cached) this.tables.set(snap, (cached = {}));
    return (cached[kind] ??= tableOf(kind, snap));
  }

  /** The snapshot before `snap` in the buffer, if any. */
  private before(snap: DecodedSnapshot): DecodedSnapshot | undefined {
    const list = this.buffer.snapshots;
    const i = list.indexOf(snap);
    return i > 0 ? list[i - 1] : undefined;
  }

  private after(snap: DecodedSnapshot): DecodedSnapshot | undefined {
    const list = this.buffer.snapshots;
    const i = list.indexOf(snap);
    return i >= 0 && i < list.length - 1 ? list[i + 1] : undefined;
  }

  /** Velocity (px per tick) of an entity at `snap`, from its known velocity or the snapshot before. Null: unknown. */
  private velocityAt(kind: EntityKind, id: number, snap: DecodedSnapshot, p: Point): { vx: number; vy: number } | null {
    if (p.vx !== undefined && p.vy !== undefined) return { vx: p.vx, vy: p.vy };
    const prev = this.before(snap);
    const q = prev ? this.table(kind, prev).get(id) : undefined;
    if (!prev || !q || q.epoch !== p.epoch) return null;
    const dx = shortest(p.x - q.x, p.wrap?.px);
    const dy = shortest(p.y - q.y, p.wrap?.py);
    if (Math.hypot(dx, dy) > TELEPORT_DISTANCE) return null;
    const dt = snap.tick - prev.tick;
    return dt > 0 ? { vx: dx / dt, vy: dy / dt } : null;
  }

  /** Where one entity of `to` is at `tick`, by this strategy. `jump`: a move over 150 px (`>=` for asteroids, as the original). */
  private place(kind: EntityKind, id: number, p: Point, bracket: Bracket, tick: number, beyond: number): Placed {
    const s = this.strategy;
    const { from, to, alpha } = bracket;
    if (beyond > 0) {
      // Past the newest snapshot (`to` is the newest): carried on along its last motion, up to the bound, then held.
      const limit = s.extrapolateMs[kind] * TICKS_PER_MS;
      if (limit <= 0) return { x: p.x, y: p.y, mode: 'held', epoch: p.epoch };
      const v = this.velocityAt(kind, id, to, p);
      if (!v) return { x: p.x, y: p.y, mode: 'held', epoch: p.epoch };
      const t = Math.min(beyond, limit);
      return this.wrapped(p, p.x + v.vx * t, p.y + v.vy * t, beyond > limit ? 'held' : 'extrap');
    }
    const legacy = s.tracking === 'legacy';
    const old = from === to ? undefined : this.table(kind, from).get(id);
    if (!old) {
      // New in `to`, or no pair at all (before the first snapshot). A new shot starts on its own path at the time drawn.
      if (!legacy && from !== to && p.vx !== undefined && p.vy !== undefined) {
        const back = to.tick - tick;
        return { x: p.x - p.vx * back, y: p.y - p.vy * back, mode: 'interp', epoch: p.epoch };
      }
      return { x: p.x, y: p.y, mode: 'interp', epoch: p.epoch };
    }
    const dx = legacy ? p.x - old.x : shortest(p.x - old.x, p.wrap?.px);
    const dy = legacy ? p.y - old.y : shortest(p.y - old.y, p.wrap?.py);
    const distance = Math.hypot(dx, dy);
    const jump = kind === 'asteroid' ? distance >= TELEPORT_DISTANCE : distance > TELEPORT_DISTANCE;
    if (jump || (!legacy && old.epoch !== p.epoch)) return { x: p.x, y: p.y, mode: 'interp', epoch: p.epoch };
    const rotation = old.r !== undefined && p.r !== undefined ? lerpAngle(old.r, p.r, alpha) : undefined;
    if (legacy) return { x: lerp(old.x, p.x, alpha), y: lerp(old.y, p.y, alpha), mode: 'interp', epoch: p.epoch, rotation };
    if (s.curve[kind] === 'hermite') {
      const span = to.tick - from.tick;
      const m0 = this.tangent(kind, id, from, old, to, p, true);
      const m1 = this.tangent(kind, id, to, p, from, old, false);
      const t = alpha;
      const t2 = t * t;
      const t3 = t2 * t;
      const h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;
      // p(t) = old + (h01 * d) + span * (h10 * m0 + h11 * m1), in the unwrapped frame of `old`.
      const x = old.x + h01 * dx + span * (h10 * m0.vx + h11 * m1.vx);
      const y = old.y + h01 * dy + span * (h10 * m0.vy + h11 * m1.vy);
      return { ...this.wrapped(p, x, y, 'interp'), rotation };
    }
    return { ...this.wrapped(p, old.x + dx * alpha, old.y + dy * alpha, 'interp'), rotation };
  }

  /**
   * The velocity (px per tick) to give a Hermite curve at `at`: the snapshot's own for shots, else the centred difference over its
   * neighbours (`other` is the bracket's other end, so the curve is never steered by a respawn on the far side).
   */
  private tangent(kind: EntityKind, id: number, at: DecodedSnapshot, p: Point, other: DecodedSnapshot, q: Point, isFrom: boolean): { vx: number; vy: number } {
    if (p.vx !== undefined && p.vy !== undefined) return { vx: p.vx, vy: p.vy };
    const far = isFrom ? this.before(at) : this.after(at);
    const r = far ? this.table(kind, far).get(id) : undefined;
    const usable = far && r && r.epoch === p.epoch;
    const a = isFrom ? (usable ? r : p) : q;
    const b = isFrom ? q : usable ? r : p;
    const ta = isFrom ? (usable ? (far as DecodedSnapshot).tick : at.tick) : other.tick;
    const tb = isFrom ? other.tick : usable ? (far as DecodedSnapshot).tick : at.tick;
    const dt = tb - ta;
    if (dt <= 0) return { vx: 0, vy: 0 };
    const dx = shortest(b.x - a.x, p.wrap?.px);
    const dy = shortest(b.y - a.y, p.wrap?.py);
    if (Math.hypot(dx, dy) > TELEPORT_DISTANCE * (dt / SNAPSHOT_EVERY_TICKS)) return { vx: 0, vy: 0 };
    return { vx: dx / dt, vy: dy / dt };
  }

  private wrapped(p: Point, x: number, y: number, mode: PlacementMode): Placed {
    if (!p.wrap || this.strategy.tracking === 'legacy') return { x, y, mode, epoch: p.epoch };
    return { x: into(x, p.wrap.lo, p.wrap.px), y: into(y, p.wrap.loY, p.wrap.py), mode, epoch: p.epoch, wrap: p.wrap };
  }

  /** Every remote entity's placement at `tick`, keyed `kind:id`. */
  /**
   * Every remote entity's placement at `tick`, keyed `kind:id`. With `frameTicks` (the frame being drawn, not a re-evaluation),
   * kinds with `catchUp` are placed on their own, later clocks and those clocks are advanced.
   */
  private placeAll(tick: number, myShip: number | null, frameTicks?: number): { bracket: Bracket; beyond: number; placed: Map<string, Placed> } | null {
    const newest = this.buffer.newest;
    if (!newest) return null;
    const s = this.strategy;
    const maxLag = s.catchUpMaxMs * TICKS_PER_MS;
    const behind = new Map<string, number>();
    if (frameTicks !== undefined) {
      for (const kind of ENTITY_KINDS) {
        const rate = s.catchUp[kind];
        if (rate <= 0) continue;
        for (const [id, p] of this.table(kind, newest)) {
          if (kind === 'ship' && id === myShip) continue;
          const key = `${kind}:${id}`;
          const was = this.lags.get(key);
          let lag = was ? Math.max(0, was.lag - frameTicks * rate) : 0;
          // Waits at the newest snapshot rather than go past it; a respawn since it began waiting is shown at once.
          if (tick - lag > newest.tick) lag = tick - newest.tick;
          if (lag > maxLag || (was && was.epoch !== p.epoch)) lag = 0;
          if (lag > 0) {
            this.lags.set(key, { lag, epoch: p.epoch });
            behind.set(key, tick - lag);
          } else this.lags.delete(key);
        }
      }
    }
    const bracket = this.buffer.bracket(tick);
    if (!bracket) return null;
    const beyond = Math.max(0, tick - newest.tick);
    const placed = new Map<string, Placed>();
    for (const kind of ENTITY_KINDS) {
      for (const [id, p] of this.table(kind, bracket.to)) {
        if (kind === 'ship' && id === myShip) continue;
        const key = `${kind}:${id}`;
        const own = behind.get(key);
        if (own === undefined) {
          placed.set(key, this.place(kind, id, p, bracket, tick, beyond));
          continue;
        }
        const mine = this.buffer.bracket(own) as Bracket;
        const q = this.table(kind, mine.to).get(id) ?? p;
        placed.set(key, { ...this.place(kind, id, q, mine, own, 0), mode: 'behind', lag: tick - own });
      }
    }
    // The last bracket asked for is the frame's own (the lab's probe reads it).
    this.buffer.bracket(tick);
    return { bracket, beyond, placed };
  }

  /**
   * Places every remote entity for the frame at `nowMs`. The local ship is left where the snapshot has it (the prediction draws it),
   * and the local ship's shots are left out.
   */
  render(nowMs: number, myShip: number | null): RemoteWorld | null {
    const tick = this.renderTick(nowMs);
    const newest = this.buffer.newest;
    const s = this.strategy;
    // Smoothing: if newer snapshots have arrived since the last frame, and that frame drew anything past the then newest, place it
    // again at the last frame's tick with what is known now; the difference is what the new snapshots corrected.
    const past = (p: Placed): boolean => p.mode === 'extrap' || p.mode === 'held';
    const correcting = s.smoothingMs > 0 && this.lastPlacedTick !== null && this.lastNewest !== newest && [...this.lastPlaced.values()].some(past);
    const again = correcting ? this.placeAll(this.lastPlacedTick as number, myShip)?.placed : undefined;
    const frameMs = this.lastFrameAt === null ? 0 : Math.max(0, nowMs - this.lastFrameAt);
    const result = this.placeAll(tick, myShip, frameMs * TICKS_PER_MS);
    if (!result || !newest) return null;
    this.lastFrameAt = nowMs;
    const { bracket, beyond, placed } = result;
    this.bracket = bracket;
    let smoothingPx = 0;
    if (s.smoothingMs > 0) {
      if (correcting) {
        for (const [key, before] of this.lastPlaced) {
          if (!past(before)) continue;
          const now = again?.get(key);
          if (!now || now.epoch !== before.epoch) {
            this.offsets.delete(key);
            continue;
          }
          const o = this.offsets.get(key) ?? { x: 0, y: 0 };
          o.x += shortest(before.x - now.x, now.wrap?.px);
          o.y += shortest(before.y - now.y, now.wrap?.py);
          if (Math.hypot(o.x, o.y) > s.smoothingSnapPx) this.offsets.delete(key);
          else this.offsets.set(key, o);
        }
      }
      const fade = Math.pow(0.5, frameMs / s.smoothingMs);
      for (const [key, o] of this.offsets) {
        const p = placed.get(key);
        if (!p || p.epoch !== this.lastPlaced.get(key)?.epoch) {
          this.offsets.delete(key);
          continue;
        }
        o.x *= fade;
        o.y *= fade;
        if (Math.hypot(o.x, o.y) < 0.05) this.offsets.delete(key);
      }
      this.lastPlaced = placed;
      this.lastPlacedTick = tick;
      this.lastNewest = newest;
    }

    const at = (kind: EntityKind, id: number, fallback: { x: number; y: number }): { x: number; y: number } => {
      const key = `${kind}:${id}`;
      const p = placed.get(key);
      if (!p) return fallback;
      const o = this.offsets.get(key);
      if (!o) return p;
      const d = Math.hypot(o.x, o.y);
      if (d > smoothingPx) smoothingPx = d;
      return { x: p.x + o.x, y: p.y + o.y };
    };

    const { to } = bracket;
    const ships = to.ships.map((sh): RemoteShip => {
      if (sh.playerNumber === myShip) return { ...sh, drawX: sh.x, drawY: sh.y };
      const p = at('ship', sh.playerNumber, sh);
      // Rotation turns with the position, the short way, and is never carried on past the newest snapshot.
      const rotation = placed.get(`ship:${sh.playerNumber}`)?.rotation;
      return rotation !== undefined ? { ...sh, rotation, drawX: p.x, drawY: p.y } : { ...sh, drawX: p.x, drawY: p.y };
    });
    const moved = <T extends { id: number; x: number; y: number }>(kind: EntityKind, list: readonly T[]): T[] =>
      list.map((e) => {
        const p = at(kind, e.id, e);
        return p.x === e.x && p.y === e.y ? e : { ...e, x: p.x, y: p.y };
      });

    const world: RemoteWorld = {
      to,
      ships,
      asteroids: moved('asteroid', to.asteroids),
      shots: moved('shot', to.shots).filter((sh) => sh.owner !== myShip),
      ufos: moved('ufo', to.ufos),
      ufoShots: moved('ufoShot', to.ufoShots),
      powerups: moved('powerup', to.powerups),
    };

    let extrapolating = false;
    let holding = false;
    let lag = 0;
    for (const p of placed.values()) {
      if (p.mode === 'extrap') extrapolating = true;
      else if (p.mode === 'held') holding = true;
      if (p.lag !== undefined && p.lag > lag) lag = p.lag;
    }
    const serverNow = this.clock.serverTick(nowMs);
    this.info = {
      renderTick: tick,
      delayTicks: serverNow - tick,
      targetDelayTicks: this.targetDelay(),
      newestTick: newest.tick,
      beyondTicks: beyond,
      extrapolating,
      holding,
      smoothingPx,
      lagMs: lag / TICKS_PER_MS,
      entities: this.record ? this.rendered(world, placed, myShip) : null,
    };
    return world;
  }

  private rendered(world: RemoteWorld, placed: Map<string, Placed>, myShip: number | null): RenderedEntity[] {
    const out: RenderedEntity[] = [];
    const add = (kind: EntityKind, id: number, x: number, y: number): void => {
      const key = `${kind}:${id}`;
      const o = this.offsets.get(key);
      const p = placed.get(key);
      out.push({ kind, id, x, y, mode: p?.mode ?? 'interp', offsetPx: o ? Math.hypot(o.x, o.y) : 0, lagMs: (p?.lag ?? 0) / TICKS_PER_MS, ...(p?.epoch !== undefined ? { epoch: p.epoch } : {}) });
    };
    for (const s of world.ships) if (s.playerNumber !== myShip) add('ship', s.playerNumber, s.drawX, s.drawY);
    for (const a of world.asteroids) add('asteroid', a.id, a.x, a.y);
    for (const s of world.shots) add('shot', s.id, s.x, s.y);
    for (const u of world.ufos) add('ufo', u.id, u.x, u.y);
    for (const s of world.ufoShots) add('ufoShot', s.id, s.x, s.y);
    for (const p of world.powerups) add('powerup', p.id, p.x, p.y);
    return out;
  }
}
