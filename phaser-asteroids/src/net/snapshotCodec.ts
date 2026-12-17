import type { AsteroidArchetype } from '../core/constants';
import type { GameSim, LightningFlash, PickupFlash, SimEvent, VolatileFlash } from '../core/game';
import type { LaserBeam } from '../core/laser';
import type { PlayerState } from '../core/player';
import type { PowerUpType } from '../core/powerup';
import type { StreakBanner } from '../core/scoring';
import type { UfoType } from '../core/ufo';
import {
  SHIP_BOOST,
  SHIP_LIGHTNING,
  SHIP_MEGA,
  SHIP_MULTI,
  SHIP_RAPID,
  SHIP_RESPAWNING,
  SHIP_SHIELD,
  type AsteroidTuple,
  type ShipTuple,
  type SnapshotMessage,
} from './protocol';

export const ARCHETYPES: readonly AsteroidArchetype[] = ['standard', 'armored', 'volatile'];
export const UFO_TYPES: readonly UfoType[] = ['large', 'small'];
export const POWERUP_TYPES: readonly PowerUpType[] = ['rapid_fire', 'shield', 'multi_shot', 'slow_motion', 'chain_lightning', 'mega_power', 'revive'];

/** Positions to 0.1 px, everything timed to 1 ms: plenty for drawing, and it keeps snapshots small. */
const px = (v: number): number => Math.round(v * 10) / 10;
const ms = (v: number): number => Math.round(v * 1000) / 1000;

/** The part of a snapshot that is the same for every member of the room. */
export type WorldSnapshot = Omit<SnapshotMessage, 't' | 'tick' | 'round' | 'ack' | 'me'>;

/**
 * Server side. Gives every entity a number the first time it is seen and keeps it for that object's life, so clients can follow
 * an asteroid or a shot from one snapshot to the next (asteroids are matched by identity, never by position). One encoder per
 * round: a new simulation starts the numbering again.
 */
export class SnapshotEncoder {
  private readonly ids = new WeakMap<object, number>();
  private nextId = 1;

  idOf(entity: object): number {
    let id = this.ids.get(entity);
    if (id === undefined) {
      id = this.nextId++;
      this.ids.set(entity, id);
    }
    return id;
  }

  encodeWorld(sim: GameSim, colorOf: (playerNumber: number) => number, events: readonly SimEvent[]): WorldSnapshot {
    const banner = sim.streakBanner;
    return {
      over: sim.isGameOver,
      time: ms(sim.time),
      ships: sim.players.map((p) => encodeShip(p, colorOf(p.playerNumber))),
      ast: sim.asteroids.filter((a) => a.alive).map((a): AsteroidTuple => [
        this.idOf(a), px(a.position.x), px(a.position.y), a.radius, ARCHETYPES.indexOf(a.archetype), a.hitPoints, a.maxHitPoints,
        a.dying ? 1 : 0, ms(a.deathTimer), ms(a.hitFlashTimer),
      ]),
      shots: sim.shots.filter((s) => s.alive).map((s) => [
        this.idOf(s), px(s.position.x), px(s.position.y), px(s.velocity.x), px(s.velocity.y), s.owner, s.charged ? 1 : 0,
      ]),
      ufos: sim.ufos.filter((u) => u.alive).map((u) => [this.idOf(u), px(u.position.x), px(u.position.y), UFO_TYPES.indexOf(u.type), u.blinkState ? 1 : 0]),
      ushots: sim.ufoShots.filter((s) => s.alive).map((s) => [this.idOf(s), px(s.position.x), px(s.position.y), px(s.velocity.x), px(s.velocity.y)]),
      pups: sim.powerups.filter((p) => p.alive).map((p) => [this.idOf(p), px(p.position.x), px(p.position.y), POWERUP_TYPES.indexOf(p.type), ms(p.lifetime)]),
      lasers: sim.isGameOver ? [] : sim.lasers.map(encodeLaser),
      pfx: sim.pickupFlashes.map((f) => [px(f.position.x), px(f.position.y), POWERUP_TYPES.indexOf(f.type), ms(f.age)]),
      vfx: sim.volatileFlashes.map((f) => [px(f.position.x), px(f.position.y), f.radius, f.depth, ms(f.age)]),
      lfx: sim.lightningFlashes.map((f) => [ms(f.age), ...f.points.flatMap((p) => [px(p.x), px(p.y)])]),
      shake: ms(sim.screenShake),
      slow: sim.slowMotion.active ? ms(sim.slowMotion.timer) : 0,
      combo: banner
        ? [sim.combo.count, banner.kills, banner.name, banner.color, ms(banner.timer), banner.duration]
        : [sim.combo.count],
      ev: events.slice(),
    };
  }
}

function encodeShip(p: PlayerState, color: number): ShipTuple {
  const flags =
    (p.isRespawning ? SHIP_RESPAWNING : 0) |
    (p.megaPower.active ? SHIP_MEGA : 0) |
    (p.boost.active ? SHIP_BOOST : 0) |
    (p.rapidFire.active ? SHIP_RAPID : 0) |
    (p.multiShot.active ? SHIP_MULTI : 0) |
    (p.shieldActive ? SHIP_SHIELD : 0) |
    (p.chainLightning.active ? SHIP_LIGHTNING : 0);
  return [p.playerNumber, color, px(p.position.x), px(p.position.y), ms(p.rotation), p.lives, p.score, flags, ms(p.boost.timer)];
}

function encodeLaser(l: LaserBeam): [number, number, number, number, number, number, number] {
  return [l.owner, px(l.start.x), px(l.start.y), px(l.end.x), px(l.end.y), ms(l.timer), l.lifetime];
}

// --- client side ------------------------------------------------------------------------------------------------------------

export interface NetShip {
  playerNumber: number;
  color: number;
  x: number;
  y: number;
  rotation: number;
  lives: number;
  score: number;
  flags: number;
  boostTimer: number;
}

export interface NetAsteroid {
  id: number;
  x: number;
  y: number;
  radius: number;
  archetype: AsteroidArchetype;
  hitPoints: number;
  maxHitPoints: number;
  dying: boolean;
  deathTimer: number;
  hitFlashTimer: number;
}

export interface NetMover {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface NetShot extends NetMover {
  owner: number;
  charged: boolean;
}

export interface NetUfo {
  id: number;
  x: number;
  y: number;
  type: UfoType;
  blink: boolean;
}

export interface NetPowerUp {
  id: number;
  x: number;
  y: number;
  type: PowerUpType;
  lifetime: number;
}

/** A snapshot as the client uses it: plain objects instead of wire tuples. */
export interface DecodedSnapshot {
  tick: number;
  round: number;
  ack: number;
  /** Ticks the server has run your ship without a command of yours (0 from servers that do not say). */
  idle: number;
  me: PlayerState | null;
  over: boolean;
  time: number;
  ships: NetShip[];
  asteroids: NetAsteroid[];
  shots: NetShot[];
  ufos: NetUfo[];
  ufoShots: NetMover[];
  powerups: NetPowerUp[];
  lasers: Array<Pick<LaserBeam, 'owner' | 'start' | 'end' | 'timer' | 'lifetime'>>;
  pickupFlashes: PickupFlash[];
  volatileFlashes: VolatileFlash[];
  lightningFlashes: LightningFlash[];
  shake: number;
  slow: number;
  comboCount: number;
  banner: StreakBanner | null;
  events: SimEvent[];
}

const typeAt = <T>(list: readonly T[], index: number, fallback: T): T => list[index] ?? fallback;

export function decodeSnapshot(m: SnapshotMessage): DecodedSnapshot {
  const [count, kills, name, color, timer, duration] = m.combo;
  return {
    tick: m.tick,
    round: m.round,
    ack: m.ack,
    idle: m.idle ?? 0,
    me: m.me,
    over: m.over,
    time: m.time,
    ships: m.ships.map(([playerNumber, c, x, y, rotation, lives, score, flags, boostTimer]) => ({
      playerNumber, color: c, x, y, rotation, lives, score, flags, boostTimer,
    })),
    asteroids: m.ast.map(([id, x, y, radius, arch, hitPoints, maxHitPoints, dying, deathTimer, hitFlashTimer]) => ({
      id, x, y, radius, archetype: typeAt(ARCHETYPES, arch, 'standard'), hitPoints, maxHitPoints, dying: dying === 1, deathTimer, hitFlashTimer,
    })),
    shots: m.shots.map(([id, x, y, vx, vy, owner, charged]) => ({ id, x, y, vx, vy, owner, charged: charged === 1 })),
    ufos: m.ufos.map(([id, x, y, type, blink]) => ({ id, x, y, type: typeAt(UFO_TYPES, type, 'large'), blink: blink === 1 })),
    ufoShots: m.ushots.map(([id, x, y, vx, vy]) => ({ id, x, y, vx, vy })),
    powerups: m.pups.map(([id, x, y, type, lifetime]) => ({ id, x, y, type: typeAt(POWERUP_TYPES, type, 'shield'), lifetime })),
    lasers: m.lasers.map(([owner, sx, sy, ex, ey, t, lifetime]) => ({ owner, start: { x: sx, y: sy }, end: { x: ex, y: ey }, timer: t, lifetime })),
    pickupFlashes: m.pfx.map(([x, y, type, age]) => ({ position: { x, y }, type: typeAt(POWERUP_TYPES, type, 'shield'), age })),
    volatileFlashes: m.vfx.map(([x, y, radius, depth, age]) => ({ position: { x, y }, radius, depth, age })),
    lightningFlashes: m.lfx.map(([age = 0, ...coords]) => {
      const points = [];
      for (let i = 0; i + 1 < coords.length; i += 2) points.push({ x: coords[i] as number, y: coords[i + 1] as number });
      return { age, points };
    }),
    shake: m.shake,
    slow: m.slow,
    comboCount: count,
    banner:
      kills !== undefined && name !== undefined && color !== undefined && timer !== undefined && duration !== undefined
        ? { kills, name, color, timer, duration }
        : null,
    events: m.ev,
  };
}
