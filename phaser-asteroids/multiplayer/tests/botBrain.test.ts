import { describe, expect, it } from 'vitest';
import { createBrain, MotionTracker, type BotWorld, type Mover } from '../../src/net/bots/brain';
import { forwardOf, headingTo, interceptPoint, turnBy } from '../../src/net/bots/geometry';

/** The AI teammate's decisions, one situation at a time (docs/multiplayer-bots.md). The controls are what its ship would press. */

const me = (patch: Partial<BotWorld['me']> = {}): BotWorld['me'] => ({
  x: 640,
  y: 360,
  rotation: 180,
  protectedNow: false,
  shielded: false,
  boostReady: true,
  boostActive: false,
  laserReady: true,
  ...patch,
});
const rock = (x: number, y: number, vx = 0, vy = 0, r = 30, id = 1): Mover => ({ id, x, y, r, vx, vy, kind: 'asteroid', hp: 1 });
const world = (patch: Partial<BotWorld> = {}): BotWorld => ({ me: me(), movers: [], pickups: [], mates: [], ...patch });
/** Runs the brain a few decisions (it eases into a turn) and returns the last controls. */
const decide = (w: BotWorld, seed = 1, n = 1) => {
  const brain = createBrain(seed);
  let out = brain(w, 1 / 30);
  for (let i = 1; i < n; i++) out = brain(w, 1 / 30);
  return out;
};

describe('geometry', () => {
  it('headings follow the game convention: 0 is down, 90 left, 180 up, 270 right', () => {
    const o = { x: 0, y: 0 };
    expect(headingTo(o, { x: 0, y: 10 })).toBeCloseTo(0);
    expect(headingTo(o, { x: -10, y: 0 })).toBeCloseTo(90);
    expect(headingTo(o, { x: 0, y: -10 })).toBeCloseTo(180);
    expect(headingTo(o, { x: 10, y: 0 })).toBeCloseTo(270);
    expect(forwardOf(180).y).toBeCloseTo(-1);
    expect(turnBy(10, 350)).toBe(20);
    expect(turnBy(350, 10)).toBe(-20);
  });

  it('leads a moving target, and gives up on one it cannot catch', () => {
    const from = { x: 0, y: 0 };
    const p = interceptPoint(from, { x: 500, y: 0 }, 0, 250, 500);
    // The target is met where it will be when the shot arrives: its own speed over the flight time.
    expect(p.x).toBe(500);
    expect(p.y).toBeGreaterThan(250);
    const away = interceptPoint(from, { x: 100, y: 0 }, 900, 0, 500);
    expect(away).toEqual({ x: 100, y: 0 });
  });
});

describe('the bot decides', () => {
  it('faces a rock and shoots when it is lined up', () => {
    // Facing up (180); the rock is straight up, well clear: fire, no need to turn.
    const out = decide(world({ movers: [rock(640, 100)] }));
    expect(out.shoot).toBe(true);
    expect(Math.abs(out.rotate)).toBeLessThan(0.2);
  });

  it('turns towards a target off to one side, and does not fire until it is on it', () => {
    // The rock is to the right (270 = right); the ship faces up: turn right, which is the direction of increasing rotation.
    const out = decide(world({ movers: [rock(1000, 360)] }));
    expect(out.rotate).toBeGreaterThan(0.5);
    expect(out.shoot).toBe(false);
    const left = decide(world({ movers: [rock(280, 360)] }));
    expect(left.rotate).toBeLessThan(-0.5);
  });

  it('leads a rock that is moving across its sights', () => {
    // The rock is straight ahead but crossing to the right fast: a still rock would be hit by firing now, this one will not be.
    const still = decide(world({ movers: [rock(640, 150)] }));
    const crossing = decide(world({ movers: [rock(640, 150, 250, 0)] }));
    expect(still.shoot).toBe(true);
    expect(crossing.shoot).toBe(false);
    expect(crossing.rotate).toBeGreaterThan(0);
  });

  it('gets out of the way of a rock on a collision course', () => {
    // A rock dead ahead and closing at 300 px/s: it must not stay still or advance. It backs off, or turns away to leave.
    const out = decide(world({ movers: [rock(640, 240, 0, 300, 40)] }), 1, 3);
    expect(out.move === -1 || (Math.abs(out.rotate) > 0.5 && out.move !== 1) || out.boost).toBe(true);
  });

  it('is not troubled by a rock that will pass well clear', () => {
    const out = decide(world({ movers: [rock(1200, 100, 0, 200)] }));
    expect(out.move).not.toBe(-1);
  });

  it('boosts when impact is a few tenths of a second away', () => {
    const brain = createBrain(3);
    const w = world({ movers: [rock(640, 305, 0, 160, 40)] });
    const out = brain(w, 1 / 30);
    expect(out.boost).toBe(true);
    expect(brain(world({ me: me({ boostReady: false }), movers: w.movers }), 1 / 30).boost).toBe(false);
  });

  it('stays out of a UFO shot already on its way', () => {
    const shot: Mover = { id: 9, x: 640, y: 210, r: 6, vx: 0, vy: 350, kind: 'ufoShot', hp: 1 };
    const out = decide(world({ movers: [shot] }), 1, 2);
    expect(out.move === -1 || Math.abs(out.rotate) > 0.3 || out.boost).toBe(true);
  });

  it('keeps off the walls', () => {
    // At the left edge, facing the wall (rotation 90 is left): it turns or backs away rather than driving in.
    const out = decide(world({ me: me({ x: 30, y: 360, rotation: 90 }) }));
    expect(out.move === -1 || Math.abs(out.rotate) > 0.3).toBe(true);
    expect(out.move).not.toBe(1);
  });

  it('flies to a Revive when a teammate is out, from across the field, and ignores it when nobody needs it', () => {
    const pickup = { x: 1150, y: 360, type: 'revive' as const, life: 14 };
    const needed = decide(world({ pickups: [pickup], mates: [{ x: 100, y: 100, lives: 0 }] }));
    expect(needed.rotate).toBeGreaterThan(0.5);
    const idle = decide(world({ pickups: [pickup], mates: [{ x: 100, y: 100, lives: 3 }] }));
    expect(idle.rotate).toBe(0);
    expect(idle.move).toBe(0);
  });

  it('boosts on the way to a distant Revive, and heads straight for a near shield', () => {
    const far = decide(world({ me: me({ x: 100, y: 360, rotation: 270 }), pickups: [{ x: 1200, y: 360, type: 'revive', life: 14 }], mates: [{ x: 700, y: 100, lives: 0 }] }));
    expect(far.move).toBe(1);
    expect(far.boost).toBe(true);
    const near = decide(world({ pickups: [{ x: 640, y: 250, type: 'shield', life: 8 }] }));
    expect(near.move).toBe(1);
  });

  it('does not chase a pickup that will be gone before it can get there, or one sitting beside a rock', () => {
    const late = decide(world({ pickups: [{ x: 640, y: 100, type: 'shield', life: 0.3 }] }));
    expect(late.move).toBe(0);
    // Two pickups at the same distance: the one beside a rock is passed over for the safe one, though it is worth more.
    const choice = decide(
      world({
        pickups: [
          { x: 880, y: 360, type: 'shield', life: 8 },
          { x: 400, y: 360, type: 'rapid_fire', life: 8 },
        ],
        movers: [rock(920, 360, 0, 0, 40)],
      }),
    );
    expect(choice.rotate).toBeLessThan(-0.5);
  });

  it('spends the Laser on a line of rocks and holds it for a lone small one', () => {
    const line = [rock(640, 250, 0, 0, 30, 1), rock(640, 180, 0, 0, 30, 2), rock(640, 110, 0, 0, 30, 3)];
    const brain = createBrain(5);
    let fired = false;
    for (let i = 0; i < 120 && !fired; i++) fired = brain(world({ movers: line }), 1 / 30).laser === true;
    expect(fired).toBe(true);
    const lone = createBrain(5);
    let wasted = false;
    for (let i = 0; i < 120; i++) if (lone(world({ movers: [rock(640, 150)] }), 1 / 30).laser) wasted = true;
    expect(wasted).toBe(false);
  });

  it('is the same bot given the same seed, and its own bot given another', () => {
    const line = [rock(640, 250, 0, 0, 30, 1), rock(640, 180, 0, 0, 30, 2), rock(640, 110, 0, 0, 30, 3)];
    const firstLaser = (seed: number): number => {
      const brain = createBrain(seed);
      for (let i = 0; i < 400; i++) if (brain(world({ movers: line }), 1 / 30).laser) return i;
      return -1;
    };
    expect(firstLaser(7)).toBe(firstLaser(7));
    expect(new Set([1, 2, 3, 4, 5, 6].map(firstLaser)).size).toBeGreaterThan(1);
  });
});

describe('motion tracking', () => {
  it('estimates velocity from successive snapshots, forgets what left, and ignores a jump', () => {
    const tracker = new MotionTracker();
    expect(tracker.velocity(1, 100, 100, 10, 60)).toEqual({ vx: 0, vy: 0 });
    const v = tracker.velocity(1, 110, 100, 12, 60);
    expect(v.vx).toBeCloseTo(300);
    expect(v.vy).toBeCloseTo(0);
    // Wrapped across the field: not a speed of thousands of px/s.
    expect(Math.hypot(tracker.velocity(1, 1500, 100, 14, 60).vx, 0)).toBeLessThan(700);
    tracker.prune(new Set());
    expect(tracker.velocity(1, 0, 0, 20, 60)).toEqual({ vx: 0, vy: 0 });
  });
});
