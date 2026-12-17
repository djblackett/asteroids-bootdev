import type { SimEvent } from '../../core/game';
import { ParticleSystem, emitBurst } from '../../core/particles';
import { NO_INPUT, type PlayerInput, type PlayerState } from '../../core/player';
import { rotateVec } from '../../core/math';
import { EXHAUST_PARTICLE_SPEED, EXHAUST_PARTICLE_SPREAD, PLAYER_RADIUS, POWERUP_RADIUS, SHOT_RADIUS, UFO_SHOT_RADIUS } from '../../core/constants';
import { UFO_STATS } from '../../core/ufo';
import { defaultRng, uniform } from '../../core/rng';
import type { StreakBanner } from '../../core/scoring';
import { FixedStepRunner } from '../../replay/fixedStepRunner';
import type { DrawableAsteroid, DrawableShip, WorldView } from '../../render/worldRenderer';
import {
  INPUT_BATCH_TICKS,
  SERVER_TICK_RATE,
  SHIP_BOOST,
  SHIP_MEGA,
  SHIP_MULTI,
  SHIP_RAPID,
  SHIP_RESPAWNING,
  SHIP_SHIELD,
  encodeInput,
  type ErrorCode,
  type InputTuple,
  type RoomInfo,
  type RoomMode,
  type RoomSummary,
  type ServerMessage,
} from '../protocol';
import { decodeSnapshot, type DecodedSnapshot, type NetMover, type NetShip } from '../snapshotCodec';
import type { NetConnection } from './connection';
import { Predictor, type PredictionStrategyName } from './prediction';
import { INTERPOLATION_DELAY_TICKS, ServerClock, SnapshotBuffer, lerp, lerpAngle, type Bracket } from './timeline';

/** A ship (or anything) that moved further than this between two snapshots jumped (respawn): it is not slid across the screen. */
const TELEPORT_DISTANCE = 150;
/** Events this far behind what is being drawn (0.5 s) arrived in the backlog of a stall: playing them all at once is noise. */
const STALE_EVENT_TICKS = SERVER_TICK_RATE / 2;
/**
 * The local ship's own shots, laser and boost are played when predicted, so the server's copies are skipped; but not within this
 * long (ms) of the controls being held, when nothing was predicted and the server's copies are the only ones.
 */
const OWN_EVENTS_AFTER_HOLD_MS = 1000;

/** Everything a renderer needs for one frame. */
export interface OnlineFrame {
  world: WorldView;
  /** The local ship as predicted (with any correction still being blended in), or null without one. */
  me: PlayerState | null;
  myShip: number | null;
  /** Every ship as drawn (for name tags and the scoreboard), the local one included. */
  ships: Array<NetShip & { drawX: number; drawY: number }>;
  comboCount: number;
  banner: StreakBanner | null;
  slowMotion: number;
  shake: number;
  time: number;
  over: boolean;
  round: number;
}

export interface OnlineGameOptions {
  now?: () => number;
  /** How the local ship is predicted (default `bounded`; the network lab switches it at run time). */
  prediction?: PredictionStrategyName;
}

/**
 * The online client, minus rendering and input devices: room state, snapshots, prediction and interpolation. A scene (or a test)
 * calls `update` once per frame with the elapsed time and a function that reads the local controls, then `frame` to get what to
 * draw. Every input goes to the server; nothing in here decides anything about the world.
 */
export class OnlineGame {
  room: RoomInfo | null = null;
  you = '';
  rooms: RoomSummary[] = [];
  lastError: { code: ErrorCode; msg: string } | null = null;
  readonly buffer = new SnapshotBuffer();
  readonly clock = new ServerClock();
  readonly predictor = new Predictor();
  readonly particles = new ParticleSystem();
  /** Snapshots received (all rounds). */
  snapshotsReceived = 0;

  private readonly runner = new FixedStepRunner();
  private nextSeq = 0;
  private outbox: InputTuple[] = [];
  private outboxFirst = 0;
  private releasedTick = -1;
  private releasedRound = -1;
  private readonly seenDying = new Set<number>();
  private readonly localEvents: SimEvent[] = [];
  private readonly listeners = new Set<(m: ServerMessage) => void>();
  private readonly now: () => number;
  private readonly stop: () => void;

  constructor(
    readonly conn: NetConnection,
    options: OnlineGameOptions = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    if (options.prediction) this.predictor.setStrategy(options.prediction);
    this.stop = conn.on((m) => this.handle(m));
    conn.onState((s) => {
      if (s === 'reconnecting') {
        // The resumed connection numbers its inputs afresh on the server; what was in flight is gone.
        this.predictor.reset();
        this.outbox = [];
      }
    });
  }

  dispose(): void {
    this.stop();
  }

  /** Room changes, errors and the like, for the lobby UI. */
  on(fn: (m: ServerMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // --- actions ---------------------------------------------------------------------------------------------------------------

  listRooms(): void {
    this.conn.send({ t: 'list' });
  }

  create(mode: RoomMode, isPublic: boolean): void {
    this.conn.send({ t: 'create', mode, public: isPublic });
  }

  join(code: string): void {
    this.conn.send({ t: 'join', code });
  }

  leave(): void {
    this.conn.send({ t: 'leave' });
  }

  start(): void {
    this.conn.send({ t: 'start' });
  }

  setMode(mode: RoomMode): void {
    this.conn.send({ t: 'mode', mode });
  }

  get isHost(): boolean {
    return this.room?.members.find((m) => m.id === this.you)?.host ?? false;
  }

  /** This client's ship number in the snapshots it has, or null. */
  get myShip(): number | null {
    return this.room?.members.find((m) => m.id === this.you)?.ship ?? null;
  }

  // --- network in --------------------------------------------------------------------------------------------------------------

  private handle(m: ServerMessage): void {
    let seatLost = false;
    switch (m.t) {
      case 'welcome':
        // Welcomed afresh while still showing a room: the seat this client was resuming is gone.
        if (!m.resumed && this.room) {
          seatLost = true;
          this.room = null;
          this.resetRound();
          this.clock.reset();
        }
        break;
      case 'room': {
        const previous = this.room;
        this.room = m.room;
        this.you = m.you;
        this.predictor.inputPolicy = m.room.inputPolicy ?? 'trim';
        if (!previous || previous.code !== m.room.code) this.resetRound();
        break;
      }
      case 'left':
        this.room = null;
        this.resetRound();
        break;
      case 'rooms':
        this.rooms = m.rooms;
        break;
      case 'error':
        this.lastError = { code: m.code, msg: m.msg };
        break;
      case 'snap': {
        const snap = decodeSnapshot(m);
        const newest = this.buffer.newest;
        if (newest && newest.round !== snap.round) this.resetRound();
        this.snapshotsReceived++;
        this.clock.observe(snap.tick, this.now());
        this.buffer.push(snap);
        this.predictor.reconcile(snap.me, snap.ack, snap.idle, this.now());
        break;
      }
      default:
        break;
    }
    for (const fn of [...this.listeners]) fn(m);
    // The server has nobody left to tell, so the client says it itself, in the server's words.
    if (seatLost) for (const fn of [...this.listeners]) fn({ t: 'left', reason: 'removed' });
  }

  private resetRound(): void {
    this.buffer.clear();
    this.predictor.reset();
    this.outbox = [];
    this.seenDying.clear();
    this.releasedTick = -1;
  }

  // --- per frame ---------------------------------------------------------------------------------------------------------------

  /** True while this client's ship is in a running round and should be driven. */
  get driving(): boolean {
    const newest = this.buffer.newest;
    return this.room?.phase === 'playing' && !!newest && !newest.over && newest.me !== null && newest.me.lives > 0 && this.predictor.state !== null;
  }

  /**
   * Advances local time by `frameDt` seconds: samples the controls once per 1/60 s tick, predicts the local ship, and sends the
   * commands in batches. @returns the events to present this frame (sounds, the kill feed), in order.
   */
  update(frameDt: number, readInput: () => PlayerInput): SimEvent[] {
    this.runner.update(frameDt, () => {
      if (!this.driving) {
        this.flush();
        return;
      }
      this.predictor.beginTick(this.now());
      const input = this.predictor.outgoing(readInput());
      if (!input) {
        // Held, and sending nothing: what is already batched goes, and the ship waits for the link.
        this.flush();
        this.predictor.applyLocal(null, NO_INPUT);
        return;
      }
      const seq = this.nextSeq++;
      if (this.outbox.length === 0) this.outboxFirst = seq;
      this.outbox.push(encodeInput(input));
      const result = this.predictor.applyLocal(seq, input);
      const ship = this.myShip ?? undefined;
      if (result) {
        if (result.shots.length > 0) this.localEvents.push({ type: 'shot_fired', player: ship });
        if (result.laser) this.localEvents.push({ type: 'laser_fired', player: ship });
        if (result.boostStarted) this.localEvents.push({ type: 'boost_started', player: ship });
        if (result.exhaust) {
          const spread = EXHAUST_PARTICLE_SPREAD / 2;
          const dir = rotateVec(result.exhaust.direction, uniform(defaultRng, -spread, spread));
          this.particles.emit(result.exhaust.position.x, result.exhaust.position.y, { x: dir.x * EXHAUST_PARTICLE_SPEED, y: dir.y * EXHAUST_PARTICLE_SPEED }, defaultRng);
        }
      }
      if (this.outbox.length >= INPUT_BATCH_TICKS) this.flush();
    });
    this.predictor.decay(frameDt);
    this.particles.update(frameDt);
    return this.releaseEvents();
  }

  private flush(): void {
    if (this.outbox.length === 0) return;
    this.conn.send({ t: 'in', s: this.outboxFirst, c: this.outbox });
    this.outbox = [];
  }

  /** The tick everything but the local ship is drawn at. */
  renderTick(): number {
    return this.clock.serverTick(this.now()) - INTERPOLATION_DELAY_TICKS;
  }

  /**
   * Events of snapshots the render time has now passed, so a sound plays when its explosion is drawn. The local ship's own
   * shots, laser and boost were already played the moment they were predicted, so the server's copies are skipped.
   */
  private releaseEvents(): SimEvent[] {
    const out = this.localEvents.splice(0);
    const render = this.renderTick();
    const mine = this.myShip;
    const heldAt = this.predictor.heldAt;
    const predictedOwn = heldAt === null || this.now() - heldAt > OWN_EVENTS_AFTER_HOLD_MS;
    for (const snap of this.buffer.snapshots) {
      const passed = snap.round > this.releasedRound || (snap.round === this.releasedRound && snap.tick > this.releasedTick);
      if (!passed || snap.tick > render) continue;
      this.releasedTick = snap.tick;
      this.releasedRound = snap.round;
      if (render - snap.tick > STALE_EVENT_TICKS) continue;
      for (const e of snap.events) {
        const own = predictedOwn && (e.type === 'shot_fired' || e.type === 'laser_fired' || e.type === 'boost_started') && e.player === mine && mine !== null;
        if (!own) out.push(e);
        this.effectFor(e, snap);
      }
    }
    return out;
  }

  /** Particles for events whose position the snapshot has (asteroids burst when they are first seen dying, in `frame`). */
  private effectFor(e: SimEvent, snap: DecodedSnapshot): void {
    if (e.type === 'ufo_destroyed') emitBurst(this.particles, e.position.x, e.position.y, 25, defaultRng);
    else if (e.type === 'player_hit' && e.player !== undefined) {
      const ship = snap.ships.find((s) => s.playerNumber === e.player);
      if (ship) emitBurst(this.particles, ship.x, ship.y, 20, defaultRng);
    }
  }

  /** What to draw now. Null until the first snapshot of the round. */
  frame(): OnlineFrame | null {
    const bracket = this.buffer.bracket(this.renderTick());
    const newest = this.buffer.newest;
    if (!bracket || !newest) return null;
    const { from, to, alpha } = bracket;
    const myShip = newest.me ? this.myShip : null;

    const asteroids = this.interpolateAsteroids(bracket);
    const ships = this.interpolateShips(bracket, myShip);
    const drawn = this.predictor.drawn();
    const drawnShips: DrawableShip[] = ships.map((s) => toDrawable(s, s.drawX, s.drawY));
    let me: PlayerState | null = null;
    if (drawn && myShip !== null) {
      me = drawn;
      const index = ships.findIndex((s) => s.playerNumber === myShip);
      if (index >= 0) {
        const entry = ships[index] as OnlineFrame['ships'][number];
        entry.drawX = me.position.x;
        entry.drawY = me.position.y;
        drawnShips[index] = me;
      }
    }

    // The local ship's shots are drawn where the prediction says they are (as far ahead as the ship itself); everyone else's
    // with the rest of the world.
    const ahead = this.predictor.leadTicks / SERVER_TICK_RATE;
    const otherShots = interpolateMovers(bracket.from.shots, bracket.to.shots, alpha).filter((s) => s.owner !== myShip);
    const ownShots = newest.shots.filter((s) => s.owner === myShip && myShip !== null).map((s) => ({ ...s, x: s.x + s.vx * ahead, y: s.y + s.vy * ahead }));
    const shots = [...otherShots, ...ownShots];

    const world: WorldView = {
      asteroids,
      powerups: interpolateMovers(from.powerups.map(asMover), to.powerups.map(asMover), alpha).map((p, i) => {
        const source = to.powerups.find((q) => q.id === p.id) ?? to.powerups[i];
        return { alive: true, type: source?.type ?? 'shield', position: { x: p.x, y: p.y }, radius: POWERUP_RADIUS, lifetime: source?.lifetime ?? 10 };
      }),
      shots: shots.map((s) => ({ alive: true, owner: s.owner, position: { x: s.x, y: s.y }, radius: SHOT_RADIUS, charged: s.charged, velocity: { x: s.vx, y: s.vy } })),
      ufos: interpolateMovers(from.ufos.map(asMover), to.ufos.map(asMover), alpha).map((u) => {
        const source = to.ufos.find((q) => q.id === u.id);
        const type = source?.type ?? 'large';
        return { alive: true, position: { x: u.x, y: u.y }, radius: UFO_STATS[type].radius, type, blinkState: source?.blink ?? false };
      }),
      ufoShots: interpolateMovers(from.ufoShots, to.ufoShots, alpha).map((s) => ({ alive: true, position: { x: s.x, y: s.y }, radius: UFO_SHOT_RADIUS })),
      players: drawnShips,
      pickupFlashes: to.pickupFlashes,
      particles: this.particles,
      volatileFlashes: to.volatileFlashes,
      lightningFlashes: to.lightningFlashes,
      lasers: to.lasers,
      isGameOver: to.over,
    };
    return {
      world,
      me,
      myShip,
      ships,
      comboCount: to.comboCount,
      banner: to.banner,
      slowMotion: to.slow,
      shake: to.shake,
      time: to.time,
      over: to.over,
      round: to.round,
    };
  }

  private interpolateAsteroids({ from, to, alpha }: Bracket): DrawableAsteroid[] {
    const before = new Map(from.asteroids.map((a) => [a.id, a]));
    return to.asteroids.map((a) => {
      const old = before.get(a.id);
      const near = old && Math.hypot(old.x - a.x, old.y - a.y) < TELEPORT_DISTANCE;
      const x = near ? lerp(old.x, a.x, alpha) : a.x;
      const y = near ? lerp(old.y, a.y, alpha) : a.y;
      if (a.dying && !this.seenDying.has(a.id)) {
        this.seenDying.add(a.id);
        emitBurst(this.particles, x, y, Math.round(8 + a.radius / 3), defaultRng);
      }
      return {
        position: { x, y },
        radius: a.radius,
        archetype: a.archetype,
        hitPoints: a.hitPoints,
        maxHitPoints: a.maxHitPoints,
        dying: a.dying,
        deathTimer: a.deathTimer,
        hitFlashTimer: a.hitFlashTimer,
        shakeOffset: a.dying ? { x: uniform(defaultRng, -3, 3), y: uniform(defaultRng, -3, 3) } : { x: 0, y: 0 },
        alive: true,
      };
    });
  }

  private interpolateShips({ from, to, alpha }: Bracket, myShip: number | null): OnlineFrame['ships'] {
    const before = new Map(from.ships.map((s) => [s.playerNumber, s]));
    return to.ships.map((s) => {
      const old = before.get(s.playerNumber);
      if (s.playerNumber === myShip || !old || Math.hypot(old.x - s.x, old.y - s.y) > TELEPORT_DISTANCE) {
        return { ...s, drawX: s.x, drawY: s.y };
      }
      return { ...s, rotation: lerpAngle(old.rotation, s.rotation, alpha), drawX: lerp(old.x, s.x, alpha), drawY: lerp(old.y, s.y, alpha) };
    });
  }
}

const asMover = (e: { id: number; x: number; y: number }): NetMover => ({ id: e.id, x: e.x, y: e.y, vx: 0, vy: 0 });

/** Entities present in `to`, slid from where they were in `from` (new ones appear where they are). */
function interpolateMovers<T extends NetMover>(from: readonly T[], to: readonly T[], alpha: number): T[] {
  const before = new Map(from.map((e) => [e.id, e]));
  return to.map((e) => {
    const old = before.get(e.id);
    if (!old || Math.hypot(old.x - e.x, old.y - e.y) > TELEPORT_DISTANCE) return e;
    return { ...e, x: lerp(old.x, e.x, alpha), y: lerp(old.y, e.y, alpha) };
  });
}

function toDrawable(s: NetShip, x: number, y: number): DrawableShip {
  return {
    playerNumber: s.playerNumber,
    position: { x, y },
    rotation: s.rotation,
    radius: PLAYER_RADIUS,
    lives: s.lives,
    isRespawning: (s.flags & SHIP_RESPAWNING) !== 0,
    shieldActive: (s.flags & SHIP_SHIELD) !== 0,
    megaPower: { active: (s.flags & SHIP_MEGA) !== 0 },
    boost: { active: (s.flags & SHIP_BOOST) !== 0, timer: s.boostTimer },
    rapidFire: { active: (s.flags & SHIP_RAPID) !== 0 },
    multiShot: { active: (s.flags & SHIP_MULTI) !== 0 },
  };
}
