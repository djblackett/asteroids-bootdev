/**
 * Plain 2-D helpers shared by every autopilot (the AI teammates in this folder and the network lab's stress bot). The game's
 * heading convention: degrees, 0 = down the screen, 90 = left, 180 = up, 270 = right.
 */
export interface Point {
  x: number;
  y: number;
}

export interface Body extends Point {
  r: number;
}

/** Degrees in the game's convention from one point to another. */
export const headingTo = (from: Point, to: Point): number => ((Math.atan2(-(to.x - from.x), to.y - from.y) * 180) / Math.PI + 360) % 360;

/** The shortest turn from `have` to `want`, in (-180, 180]. */
export const turnBy = (want: number, have: number): number => {
  const d = (((want - have) % 360) + 360) % 360;
  return d > 180 ? d - 360 : d;
};

/** The unit vector a ship with this heading points along (the inverse of `headingTo`). */
export const forwardOf = (heading: number): Point => {
  const r = (heading * Math.PI) / 180;
  return { x: -Math.sin(r), y: Math.cos(r) };
};

/**
 * Where a shot fired now at `speed` meets something at `target` moving at (`vx`, `vy`), from a shooter at `from`: the point to aim at.
 * Falls back to the target's own position when it cannot be caught.
 */
export function interceptPoint(from: Point, target: Point, vx: number, vy: number, speed: number): Point {
  const dx = target.x - from.x;
  const dy = target.y - from.y;
  const a = vx * vx + vy * vy - speed * speed;
  const b = 2 * (dx * vx + dy * vy);
  const c = dx * dx + dy * dy;
  let t = -1;
  if (Math.abs(a) < 1e-6) {
    if (Math.abs(b) > 1e-6) t = -c / b;
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const root = Math.sqrt(disc);
      const t1 = (-b - root) / (2 * a);
      const t2 = (-b + root) / (2 * a);
      t = t1 > 0 && t2 > 0 ? Math.min(t1, t2) : Math.max(t1, t2);
    }
  }
  if (!(t > 0) || t > 3) return { x: target.x, y: target.y };
  return { x: target.x + vx * t, y: target.y + vy * t };
}
