import { describe, expect, it } from 'vitest';
import { createBot, headingTo, turnBy, type BotView } from '../web/bot';

const view = (over: Partial<BotView> = {}): BotView => ({ me: { x: 640, y: 360, rotation: 0 }, targets: [], hazards: [], ships: [], hostile: false, ...over });
const run = (seed: number, v: BotView, ticks = 600) => {
  const bot = createBot(seed);
  return Array.from({ length: ticks }, () => bot(v, 1 / 60));
};

describe('autopilot', () => {
  it('uses the game angle convention', () => {
    expect(headingTo({ x: 0, y: 0 }, { x: 0, y: 10 })).toBe(0);
    expect(headingTo({ x: 0, y: 0 }, { x: -10, y: 0 })).toBe(90);
    expect(turnBy(10, 350)).toBe(20);
    expect(turnBy(350, 10)).toBe(-20);
  });

  it('repeats itself for the same seed', () => {
    expect(run(3, view())).toEqual(run(3, view()));
    expect(run(3, view())).not.toEqual(run(4, view()));
  });

  it('accelerates, turns both ways, reverses and boosts with nothing around', () => {
    const inputs = run(1, view(), 3600);
    for (const test of [(i: (typeof inputs)[number]) => i.move === 1, (i: (typeof inputs)[number]) => i.move === -1, (i: (typeof inputs)[number]) => i.rotate === 1, (i: (typeof inputs)[number]) => i.rotate === -1, (i: (typeof inputs)[number]) => !!i.boost]) {
      expect(inputs.some(test)).toBe(true);
    }
  });

  it('shoots at what it faces', () => {
    const [first] = run(1, view({ targets: [{ x: 640, y: 560, r: 30 }] }), 1);
    expect(first?.shoot).toBe(true);
  });

  it('gets out of the way of something close', () => {
    // Facing down (towards +y), with a rock just below: back away, or turn and leave.
    const [first] = run(1, view({ targets: [{ x: 640, y: 420, r: 30 }] }), 1);
    expect(first?.move).toBe(-1);
  });
});
