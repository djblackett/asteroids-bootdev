/**
 * The autopilot. It plays from what its own screen shows (so it is as badly informed as a person on that connection would be) and
 * deliberately does the things that strain synchronisation: hard reversals, boosts, sudden evasions and constant fire.
 * Pure: the same seed and views give the same inputs.
 */
import { SCREEN_HEIGHT, SCREEN_WIDTH, UFO_SHOT_RADIUS } from '../../src/core/constants';
import type { PlayerInput } from '../../src/core/player';
import { seededRng } from '../../src/core/rng';
import type { OnlineFrame } from '../../src/net/client/onlineGame';

export interface Point {
  x: number;
  y: number;
}

export interface Body extends Point {
  r: number;
}

export interface BotView {
  me: Point & { rotation: number };
  /** Things to keep away from and to shoot: asteroids and UFOs. */
  targets: Body[];
  /** Things to keep away from only: enemy shots. */
  hazards: Body[];
  /** Other ships: kept at arm's length, and shot at when `hostile`. */
  ships: Body[];
  hostile: boolean;
}

const SHIP_RADIUS = 20;
/** Start steering away when the gap to something is below this (px). */
const DANGER_GAP = 110;
const WALL_MARGIN = 100;

type Manoeuvre = 'cruise' | 'turn' | 'dash' | 'reverse';

/** Degrees in the game's convention (0 = down, 90 = left) from one point to another. */
export const headingTo = (from: Point, to: Point): number => ((Math.atan2(-(to.x - from.x), to.y - from.y) * 180) / Math.PI + 360) % 360;

/** The shortest turn from `have` to `want`, in (-180, 180]. */
export const turnBy = (want: number, have: number): number => {
  const d = (((want - have) % 360) + 360) % 360;
  return d > 180 ? d - 360 : d;
};

export function createBot(seed: number): (view: BotView, dt: number) => PlayerInput {
  const rng = seededRng(seed);
  const between = (lo: number, hi: number): number => lo + rng() * (hi - lo);
  let time = 0;
  let manoeuvre: Manoeuvre = 'cruise';
  let manoeuvreUntil = 0;
  let turnDirection = 1;
  let boostUntil = 0;
  let laserAt = between(2, 6);

  return (view, dt) => {
    time += dt;
    const { me } = view;

    // Push away from anything close, harder the closer it is.
    let ax = 0;
    let ay = 0;
    let closest = Infinity;
    for (const body of [...view.targets, ...view.hazards, ...view.ships]) {
      const dx = me.x - body.x;
      const dy = me.y - body.y;
      const distance = Math.hypot(dx, dy) || 1;
      const gap = distance - body.r - SHIP_RADIUS;
      closest = Math.min(closest, gap);
      if (gap >= DANGER_GAP) continue;
      const weight = ((DANGER_GAP - Math.max(0, gap)) / DANGER_GAP) ** 2;
      ax += (dx / distance) * weight;
      ay += (dy / distance) * weight;
    }
    const threatened = Math.hypot(ax, ay) > 0.1;
    if (me.x < WALL_MARGIN) ax += 0.6 * (1 - me.x / WALL_MARGIN);
    if (me.x > SCREEN_WIDTH - WALL_MARGIN) ax -= 0.6 * (1 - (SCREEN_WIDTH - me.x) / WALL_MARGIN);
    if (me.y < WALL_MARGIN) ay += 0.6 * (1 - me.y / WALL_MARGIN);
    if (me.y > SCREEN_HEIGHT - WALL_MARGIN) ay -= 0.6 * (1 - (SCREEN_HEIGHT - me.y) / WALL_MARGIN);

    if (time >= manoeuvreUntil) {
      const roll = rng();
      manoeuvre = roll < 0.45 ? 'cruise' : roll < 0.72 ? 'turn' : roll < 0.87 ? 'dash' : 'reverse';
      manoeuvreUntil = time + (manoeuvre === 'turn' ? between(0.25, 0.6) : between(0.5, 1.4));
      turnDirection = rng() < 0.5 ? -1 : 1;
      if (manoeuvre === 'dash') boostUntil = time + 0.1;
    }

    const prey = view.hostile ? [...view.targets, ...view.ships] : view.targets;
    let target: Body | undefined;
    let range = Infinity;
    for (const body of prey) {
      const d = Math.hypot(body.x - me.x, body.y - me.y);
      if (d < range && body.x > 0 && body.x < SCREEN_WIDTH && body.y > 0 && body.y < SCREEN_HEIGHT) {
        target = body;
        range = d;
      }
    }
    const aim = target ? turnBy(headingTo(me, target), me.rotation) : null;

    let rotate = 0;
    let move = 0;
    if (Math.hypot(ax, ay) > 0.15) {
      // Evade: face the way out, or back out if facing the threat.
      const escape = turnBy(headingTo(me, { x: me.x + ax, y: me.y + ay }), me.rotation);
      const forwards = Math.abs(escape) <= 100;
      const off = forwards ? escape : turnBy(escape + 180, 0);
      rotate = Math.abs(off) > 6 ? Math.sign(off) : 0;
      move = forwards ? 1 : -1;
      if (closest < 30 && rng() < 0.05) boostUntil = time + 0.1;
    } else if (manoeuvre === 'turn') {
      rotate = turnDirection;
      move = 1;
    } else {
      rotate = aim !== null && Math.abs(aim) > 5 ? Math.sign(aim) : 0;
      if (manoeuvre === 'reverse') move = -1;
      else if (manoeuvre === 'dash') move = 1;
      else move = range > 220 ? 1 : range < 130 ? -1 : 0;
    }

    const laser = time >= laserAt && aim !== null && Math.abs(aim) < 8;
    if (laser) laserAt = time + between(3, 7);
    return {
      rotate,
      move,
      shoot: threatened || (aim !== null && Math.abs(aim) < 22),
      laser,
      boost: time < boostUntil,
    };
  };
}

/** What the autopilot sees of a drawn frame: its own ship as drawn, and everything else where this client drew it. */
export function botViewOf(frame: OnlineFrame | null, hostile: boolean): BotView | null {
  if (!frame?.me) return null;
  const { world, me, myShip } = frame;
  const body = (p: { position: { x: number; y: number } }, r: number): Body => ({ x: p.position.x, y: p.position.y, r });
  return {
    me: { x: me.position.x, y: me.position.y, rotation: me.rotation },
    targets: [...world.asteroids.filter((a) => !a.dying).map((a) => body(a, a.radius)), ...world.ufos.map((u) => body(u, u.radius))],
    hazards: world.ufoShots.map((s) => body(s, UFO_SHOT_RADIUS)),
    ships: frame.ships.filter((s) => s.playerNumber !== myShip && s.lives > 0).map((s) => ({ x: s.drawX, y: s.drawY, r: 20 })),
    hostile,
  };
}
