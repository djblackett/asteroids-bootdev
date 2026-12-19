/**
 * The duellist autopilot (docs/multiplayer-combat.md), shared by the offline combat lab (lab/sim/combat.ts) and the live lab's
 * pages (a tour with `"bot": "duellist"`). It plays from what its own screen draws, like a person on that connection would.
 */
import { PLAYER_SHOOT_SPEED, SCREEN_HEIGHT, SCREEN_WIDTH } from '../../src/core/constants';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { seededRng } from '../../src/core/rng';
import type { OnlineFrame } from '../../src/net/client/onlineGame';
import { headingTo, turnBy } from './bot';

/** The drawn target and how fast it is drawn moving (from the last 100 ms of frames). */
export class Tracker {
  private readonly seen: Array<{ t: number; x: number; y: number }> = [];
  observe(t: number, x: number, y: number): void {
    const last = this.seen[this.seen.length - 1];
    // A jump (a respawn drawn, a new trial) starts the history again.
    if (last && Math.hypot(x - last.x, y - last.y) > 80) this.seen.length = 0;
    this.seen.push({ t, x, y });
    while (this.seen.length > 2 && (this.seen[0] as { t: number }).t < t - 100) this.seen.shift();
  }
  get velocity(): { x: number; y: number } {
    const a = this.seen[0];
    const b = this.seen[this.seen.length - 1];
    if (!a || !b || b.t - a.t < 30) return { x: 0, y: 0 };
    return { x: ((b.x - a.x) * 1000) / (b.t - a.t), y: ((b.y - a.y) * 1000) / (b.t - a.t) };
  }
  reset(): void {
    this.seen.length = 0;
  }
}

/** Where to aim a shot from `from` at a body at `at` moving at `v` (px/s): the intercept, or the body itself if there is none. */
export function intercept(from: { x: number; y: number }, at: { x: number; y: number }, v: { x: number; y: number }, speed = PLAYER_SHOOT_SPEED): { x: number; y: number } {
  const dx = at.x - from.x;
  const dy = at.y - from.y;
  const a = v.x * v.x + v.y * v.y - speed * speed;
  const b = 2 * (dx * v.x + dy * v.y);
  const c = dx * dx + dy * dy;
  const disc = b * b - 4 * a * c;
  if (Math.abs(a) < 1e-9 || disc < 0) return at;
  const t1 = (-b - Math.sqrt(disc)) / (2 * a);
  const t2 = (-b + Math.sqrt(disc)) / (2 * a);
  const t = Math.min(...[t1, t2].filter((x) => x > 0));
  return Number.isFinite(t) ? { x: at.x + v.x * t, y: at.y + v.y * t } : at;
}

/** The nearest other ship as this client drew it (in a duel, the only one). */
export const otherShip = (frame: OnlineFrame | null): { x: number; y: number } | null => {
  const me = frame?.me?.position;
  let best: { x: number; y: number } | null = null;
  let bestD = Infinity;
  for (const s of frame?.ships ?? []) {
    if (s.playerNumber === frame?.myShip || s.lives <= 0) continue;
    const d = me ? Math.hypot(s.drawX - me.x, s.drawY - me.y) : 0;
    if (d < bestD) {
      bestD = d;
      best = { x: s.drawX, y: s.drawY };
    }
  }
  return best;
};

/**
 * A duellist that plays by its own screen: it alternates between attacking (face the other ship, leading it by its drawn motion,
 * and fire when aimed) and evading (turn across the line between them and fly, sometimes boosted), dodges drawn shots that would
 * pass close, keeps off the walls, and fires its laser now and then when aimed. Seeded and pure.
 */
export function duellist(seed: number): (view: { frame: OnlineFrame | null; now: number }) => PlayerInput {
  const rng = seededRng(seed);
  const tracker = new Tracker();
  let mode: 'attack' | 'evade' = 'attack';
  let until = 0;
  let side = 1;
  let laserAt = 2000 + rng() * 3000;
  let boostAt = 4000 + rng() * 6000;
  return ({ frame, now }) => {
    const me = frame?.me;
    const enemy = otherShip(frame);
    if (!frame || !me || !enemy) return NO_INPUT;
    tracker.observe(now, enemy.x, enemy.y);
    const toEnemy = headingTo(me.position, enemy);
    const range = Math.hypot(enemy.x - me.position.x, enemy.y - me.position.y);
    // A drawn enemy shot that will pass within 40 px in the next 0.6 s: dodge across its path.
    let threat: { x: number; y: number; vx: number; vy: number } | null = null;
    for (const s of frame.world.shots) {
      if (s.owner === frame.myShip) continue;
      const rx = me.position.x - s.position.x;
      const ry = me.position.y - s.position.y;
      const v2 = s.velocity.x ** 2 + s.velocity.y ** 2 || 1;
      const t = (rx * s.velocity.x + ry * s.velocity.y) / v2;
      if (t < 0 || t > 0.6) continue;
      const miss = Math.hypot(rx - s.velocity.x * t, ry - s.velocity.y * t);
      if (miss < 40) threat = { x: s.position.x, y: s.position.y, vx: s.velocity.x, vy: s.velocity.y };
    }
    if (threat && mode !== 'evade') {
      mode = 'evade';
      until = now + 350;
      const cross = threat.vx * (me.position.y - threat.y) - threat.vy * (me.position.x - threat.x);
      side = cross >= 0 ? 1 : -1;
    }
    if (now >= until) {
      mode = mode === 'attack' ? 'evade' : 'attack';
      until = now + (mode === 'attack' ? 600 + rng() * 900 : 400 + rng() * 600);
      side = rng() < 0.5 ? -1 : 1;
    }
    const input: PlayerInput = { ...NO_INPUT };
    let heading: number;
    if (mode === 'attack') {
      heading = headingTo(me.position, intercept(me.position, enemy, tracker.velocity));
      input.move = range > 480 ? 1 : range < 220 ? -1 : 0;
      const aimed = Math.abs(turnBy(heading, me.rotation)) < 2;
      input.shoot = aimed;
      if (aimed && now >= laserAt) {
        input.laser = true;
        laserAt = now + 3000 + rng() * 4000;
      }
    } else {
      heading = (toEnemy + 90 * side + 360) % 360;
      input.move = 1;
      if (now >= boostAt) {
        input.boost = true;
        boostAt = now + 8500 + rng() * 6000;
      }
    }
    // Walls: head for the middle instead.
    const margin = 110;
    const { x, y } = me.position;
    if (x < margin || x > SCREEN_WIDTH - margin || y < margin || y > SCREEN_HEIGHT - margin) {
      heading = headingTo(me.position, { x: SCREEN_WIDTH / 2, y: SCREEN_HEIGHT / 2 });
      input.move = 1;
    }
    input.steer = { heading, mode: 'point' };
    return input;
  };
}
