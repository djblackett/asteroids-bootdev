/**
 * The AI teammate's mind: one pure function from what the bot can see to the controls it presses. Cheap on purpose (no search, no
 * planning beyond a second or so ahead) and honest: everything it knows came out of the snapshots the server sent it, the same
 * ones a person's screen is drawn from. It does not (cannot) look at the simulation, a room, the server or other clients.
 *
 * What it does, in priority order: get out of the way of whatever will hit it within about a second (asteroids, UFOs, UFO shots,
 * the walls), pick up what is worth having (a Revive when a teammate is out, shields and the rest when they are close and safe),
 * and shoot the most urgent thing in front of it, leading moving targets. It flies only along its own nose, as a person must, so
 * it faces what it shoots at and strafes by flying forwards or backwards while it does.
 *
 * Pure: the same view sequence and seed give the same controls.
 */
import { PLAYER_RADIUS, PLAYER_SHOOT_SPEED, PLAYER_SPEED, POWERUP_RADIUS, SCREEN_HEIGHT, SCREEN_WIDTH } from '../../core/constants';
import { NO_INPUT, type PlayerInput, type PlayerState } from '../../core/player';
import type { PowerUpType } from '../../core/powerup';
import { seededRng } from '../../core/rng';
import type { DecodedSnapshot } from '../snapshotCodec';
import { headingTo, interceptPoint, turnBy, type Point } from './geometry';

/** A thing in the field and how it is moving (estimated from successive snapshots, or given by the snapshot for shots). */
export interface Mover extends Point {
  id: number;
  r: number;
  vx: number;
  vy: number;
  kind: 'asteroid' | 'ufo' | 'ufoShot';
  /** Hit points left (asteroids; 1 for the rest). */
  hp: number;
}

export interface Pickup extends Point {
  type: PowerUpType;
  /** Seconds before it disappears. */
  life: number;
}

export interface Mate extends Point {
  lives: number;
}

export interface BotWorld {
  me: {
    x: number;
    y: number;
    rotation: number;
    protectedNow: boolean;
    shielded: boolean;
    boostReady: boolean;
    boostActive: boolean;
    laserReady: boolean;
  };
  movers: Mover[];
  pickups: Pickup[];
  mates: Mate[];
}

const HORIZON = 1.4;
/** How much clear air (px) beyond touching the bot wants between itself and anything's closest approach. */
const MARGIN = 38;
const WALL_MARGIN = 90;
const GRAB_RADIUS = PLAYER_RADIUS + POWERUP_RADIUS;
/** Degrees of turn at which the stick is fully over; closer to the aim it is eased off, so the nose settles instead of hunting. */
const FULL_TURN_AT = 16;

const POWERUP_VALUE: Record<PowerUpType, number> = {
  revive: 0.3,
  shield: 2,
  mega_power: 2,
  rapid_fire: 1.5,
  multi_shot: 1.5,
  chain_lightning: 1.5,
  slow_motion: 1,
};
/** Worth of a Revive while a teammate is out of lives. */
const REVIVE_VALUE_NEEDED = 4;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Remembers where things were so their velocities can be estimated: a snapshot gives positions only (shots excepted). It also
 * smooths (a snapshot is 0.1 px and 2 ticks apart) and discards implausible jumps (an object that wrapped or respawned).
 */
export class MotionTracker {
  private last = new Map<number, { x: number; y: number; tick: number; vx: number; vy: number }>();

  reset(): void {
    this.last.clear();
  }

  /** Velocity (px/s) of the thing with this id as of `tick` (60 ticks a second); zero the first time it is seen. */
  velocity(id: number, x: number, y: number, tick: number, tickRate: number): { vx: number; vy: number } {
    const before = this.last.get(id);
    let vx = 0;
    let vy = 0;
    if (before && tick > before.tick) {
      const dt = (tick - before.tick) / tickRate;
      const mx = (x - before.x) / dt;
      const my = (y - before.y) / dt;
      if (Math.hypot(mx, my) < 700) {
        vx = before.vx === 0 && before.vy === 0 ? mx : before.vx * 0.4 + mx * 0.6;
        vy = before.vx === 0 && before.vy === 0 ? my : before.vy * 0.4 + my * 0.6;
      }
    }
    this.last.set(id, { x, y, tick, vx, vy });
    return { vx, vy };
  }

  /** Forgets everything not in `alive` (so the map does not grow over a long round). */
  prune(alive: ReadonlySet<number>): void {
    for (const id of this.last.keys()) if (!alive.has(id)) this.last.delete(id);
  }
}

/** What the bot sees in one decoded snapshot, or null when it has no ship in play. */
export function worldFrom(snap: DecodedSnapshot, tracker: MotionTracker, tickRate: number): BotWorld | null {
  const me: PlayerState | null = snap.me;
  if (!me || me.lives <= 0) return null;
  const alive = new Set<number>();
  const movers: Mover[] = [];
  for (const a of snap.asteroids) {
    if (a.dying) continue;
    alive.add(a.id);
    const { vx, vy } = tracker.velocity(a.id, a.x, a.y, snap.tick, tickRate);
    movers.push({ id: a.id, x: a.x, y: a.y, r: a.radius, vx, vy, kind: 'asteroid', hp: a.hitPoints });
  }
  for (const u of snap.ufos) {
    alive.add(u.id);
    const { vx, vy } = tracker.velocity(u.id, u.x, u.y, snap.tick, tickRate);
    movers.push({ id: u.id, x: u.x, y: u.y, r: u.type === 'large' ? 26 : 16, vx, vy, kind: 'ufo', hp: 1 });
  }
  for (const s of snap.ufoShots) {
    alive.add(s.id);
    movers.push({ id: s.id, x: s.x, y: s.y, r: 6, vx: s.vx, vy: s.vy, kind: 'ufoShot', hp: 1 });
  }
  tracker.prune(alive);
  return {
    me: {
      x: me.position.x,
      y: me.position.y,
      rotation: me.rotation,
      protectedNow: me.isRespawning,
      shielded: me.shieldActive,
      boostReady: !me.boost.active && me.boost.cooldown <= 0,
      boostActive: me.boost.active,
      laserReady: me.laser.shotsRemaining > 0 && me.laser.cooldown <= 0,
    },
    movers,
    pickups: snap.powerups.map((p) => ({ x: p.x, y: p.y, type: p.type, life: p.lifetime })),
    mates: snap.ships.filter((s) => s.playerNumber !== me.playerNumber).map((s) => ({ x: s.x, y: s.y, lives: s.lives })),
  };
}

export type Brain = (world: BotWorld, dt: number) => PlayerInput;

/** A fresh mind. `skill` (0..1) trims how well it does: 1 is the default, lower makes the bot slower to react and looser in aim. */
export function createBrain(seed: number, skill = 1): Brain {
  const rng = seededRng(seed);
  let time = 0;
  let targetId = -1;
  let boostUntil = 0;
  let laserAfter = 1 + rng() * 2;
  // A little personality, fixed per bot: how close it likes to fight.
  const comfort = 190 + rng() * 80;
  const tolerance = 1 + (1 - skill) * 6;

  return (world, dt) => {
    time += dt;
    const { me } = world;
    const here: Point = { x: me.x, y: me.y };

    // --- what will hit me -------------------------------------------------------------------------------------------------
    let ex = 0;
    let ey = 0;
    let impact = Infinity;
    const careless = me.protectedNow ? 0.15 : me.shielded ? 0.55 : 1;
    for (const m of world.movers) {
      const px = m.x - me.x;
      const py = m.y - me.y;
      const speed2 = m.vx * m.vx + m.vy * m.vy;
      const t = speed2 > 1 ? clamp(-(px * m.vx + py * m.vy) / speed2, 0, HORIZON) : 0;
      const cx = px + m.vx * t;
      const cy = py + m.vy * t;
      const miss = Math.hypot(cx, cy);
      const clearance = miss - m.r - PLAYER_RADIUS;
      if (clearance >= MARGIN) continue;
      const weight = (((MARGIN - clearance) / (MARGIN + m.r)) * careless) / (0.35 + t);
      // Away from where it will be at its closest; sideways to its path if it is coming straight at me.
      let ax = -cx;
      let ay = -cy;
      if (miss < 4) {
        ax = -m.vy;
        ay = m.vx;
      }
      const len = Math.hypot(ax, ay) || 1;
      ex += (ax / len) * weight;
      ey += (ay / len) * weight;
      if (clearance < 4) impact = Math.min(impact, t);
    }
    if (me.x < WALL_MARGIN) ex += 0.8 * (1 - me.x / WALL_MARGIN);
    if (me.x > SCREEN_WIDTH - WALL_MARGIN) ex -= 0.8 * (1 - (SCREEN_WIDTH - me.x) / WALL_MARGIN);
    if (me.y < WALL_MARGIN) ey += 0.8 * (1 - me.y / WALL_MARGIN);
    if (me.y > SCREEN_HEIGHT - WALL_MARGIN) ey -= 0.8 * (1 - (SCREEN_HEIGHT - me.y) / WALL_MARGIN);
    // Teammates: spread out a little, there is nothing to gain by stacking.
    for (const mate of world.mates) {
      if (mate.lives <= 0) continue;
      const dx = me.x - mate.x;
      const dy = me.y - mate.y;
      const d = Math.hypot(dx, dy) || 1;
      if (d < 110) {
        ex += (dx / d) * 0.25 * (1 - d / 110);
        ey += (dy / d) * 0.25 * (1 - d / 110);
      }
    }
    const urgency = Math.hypot(ex, ey);

    // --- what to shoot ----------------------------------------------------------------------------------------------------
    interface Aim {
      mover: Mover;
      point: Point;
      distance: number;
      error: number;
      score: number;
    }
    let best: Aim | null = null;
    const inBeam: Aim[] = [];
    for (const m of world.movers) {
      if (m.kind === 'ufoShot') continue;
      const point = interceptPoint(here, m, m.vx, m.vy, PLAYER_SHOOT_SPEED);
      if (point.x < 0 || point.x > SCREEN_WIDTH || point.y < 0 || point.y > SCREEN_HEIGHT) continue;
      const distance = Math.hypot(point.x - me.x, point.y - me.y);
      const error = turnBy(headingTo(here, point), me.rotation);
      // Nearer is better; a UFO shoots back, and something about to hit me is the problem to solve first.
      const px = m.x - me.x;
      const py = m.y - me.y;
      const closing = (px * m.vx + py * m.vy) / (Math.hypot(px, py) || 1) < -20;
      let score = distance + Math.abs(error) * 1.2;
      if (m.kind === 'ufo') score -= 140;
      if (closing && distance < 320) score -= 120;
      if (m.id === targetId) score -= 70;
      const aim = { mover: m, point, distance, error, score };
      if (best === null || score < best.score) best = aim;
      inBeam.push(aim);
    }
    targetId = best ? best.mover.id : -1;

    // --- what to fetch ----------------------------------------------------------------------------------------------------
    const mateDown = world.mates.some((m) => m.lives <= 0);
    let goal: Pickup | null = null;
    let goalScore = 0.9;
    for (const p of world.pickups) {
      const distance = Math.hypot(p.x - me.x, p.y - me.y);
      if (p.life < Math.max(0, distance - GRAB_RADIUS) / PLAYER_SPEED + 0.3) continue;
      const value = p.type === 'revive' ? (mateDown ? REVIVE_VALUE_NEEDED : POWERUP_VALUE.revive) : POWERUP_VALUE[p.type];
      // Not into the middle of something: a pickup beside a rock is only worth it for a Revive.
      let risky = false;
      for (const m of world.movers) {
        if (Math.hypot(m.x - p.x, m.y - p.y) < m.r + 70) {
          risky = true;
          break;
        }
      }
      if (risky && value < REVIVE_VALUE_NEEDED) continue;
      const score = (value * 400) / (distance + 100);
      if (score > goalScore) {
        goal = p;
        goalScore = score;
      }
    }

    // --- the controls -----------------------------------------------------------------------------------------------------
    const turn = (error: number): number => (Math.abs(error) < tolerance * 0.4 ? 0 : clamp(error / FULL_TURN_AT, -1, 1));
    let rotate = 0;
    let move = 0;
    let boost = false;

    if (urgency > 0.2) {
      const escape = turnBy(headingTo(here, { x: me.x + ex, y: me.y + ey }), me.rotation);
      const along = Math.cos((escape * Math.PI) / 180);
      if (Math.abs(along) > 0.55 && best) {
        // The way out is along my own nose, forwards or backwards: go that way and keep my guns on the target.
        move = Math.sign(along);
        rotate = turn(best.error);
      } else {
        // Turn to face the way out (or its opposite, to back out), moving as soon as roughly pointed.
        const forwards = Math.abs(escape) <= 100;
        const off = forwards ? escape : turnBy(escape + 180, 0);
        rotate = turn(off);
        move = Math.abs(off) < 70 ? (forwards ? 1 : -1) : 0;
      }
      if (impact < 0.4 && me.boostReady && !me.protectedNow) boostUntil = time + 0.1;
    } else if (goal) {
      const error = turnBy(headingTo(here, goal), me.rotation);
      rotate = turn(error);
      move = Math.abs(error) < 100 ? 1 : 0;
      const far = Math.hypot(goal.x - me.x, goal.y - me.y);
      if (goal.type === 'revive' && mateDown && far > 320 && me.boostReady && Math.abs(error) < 20 && goal.life > far / (PLAYER_SPEED * 2) + 0.5) {
        boostUntil = time + 0.1;
      }
    } else if (best) {
      rotate = turn(best.error);
      if (best.distance > comfort + 70) move = 1;
      else if (best.distance < comfort - 70) move = -1;
    } else {
      // Nothing to do: drift towards the middle, with a gentle turn.
      const error = turnBy(headingTo(here, { x: SCREEN_WIDTH / 2, y: SCREEN_HEIGHT / 2 }), me.rotation);
      if (Math.hypot(me.x - SCREEN_WIDTH / 2, me.y - SCREEN_HEIGHT / 2) > 160) {
        rotate = turn(error);
        move = Math.abs(error) < 90 ? 1 : 0;
      }
    }

    // Fire at whatever is in front: the aimed-at target within its own angular size, or anything else the nose happens to cover.
    let shoot = false;
    for (const a of inBeam) {
      if (a.distance > 640) continue;
      const half = (Math.atan2(a.mover.r + 2, Math.max(a.distance, 1)) * 180) / Math.PI;
      if (Math.abs(a.error) <= half + tolerance) {
        shoot = true;
        break;
      }
    }

    // The Laser Beam: when it would hit several things, or a UFO, or something armoured.
    let laser = false;
    if (me.laserReady && time >= laserAfter && !me.protectedNow) {
      let hits = 0;
      let valuable = false;
      for (const a of inBeam) {
        const half = (Math.atan2(a.mover.r, Math.max(a.distance, 1)) * 180) / Math.PI;
        if (Math.abs(a.error) <= half + 1.5) {
          hits++;
          if (a.mover.kind === 'ufo' || a.mover.hp >= 2) valuable = true;
        }
      }
      if (hits >= 3 || (valuable && hits >= 1)) {
        laser = true;
        laserAfter = time + 2.5 + rng() * 2;
      }
    }

    if (time < boostUntil && me.boostReady) boost = true;
    if (!shoot && !laser && !boost && rotate === 0 && move === 0 && !best && !goal) return { ...NO_INPUT };
    return { rotate, move, shoot, laser, boost };
  };
}
