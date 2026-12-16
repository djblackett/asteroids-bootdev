import { describe, expect, it } from 'vitest';
import { seededRng } from '../../src/core/rng';
import { cleanLink, type Link } from '../shared/conditions';
import { Shaper, type Clock } from '../server/shaper';

/** A clock the test turns by hand. */
function manualClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => (timers.set(++nextId, { at: now + ms, fn }), nextId),
    clearTimeout: (h) => void timers.delete(h as number),
  };
  const advance = (to: number): void => {
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = to;
  };
  return { clock, advance, now: () => now };
}

function setup(link: Partial<Link>, seed = 1) {
  const time = manualClock();
  const state = { link: { ...cleanLink(), ...link }, stalled: false };
  const shaper = new Shaper(() => state.link, () => state.stalled, seededRng(seed), time.clock);
  const arrived: Array<{ id: number; at: number }> = [];
  const send = (id: number, bytes = 100, droppable = true) => shaper.push(bytes, () => arrived.push({ id, at: time.now() }), droppable);
  return { ...time, state, shaper, send, arrived };
}

describe('shaper', () => {
  it('passes straight through a clean link', () => {
    const t = setup({});
    t.send(1);
    expect(t.arrived).toEqual([{ id: 1, at: 0 }]);
  });

  it('adds the latency', () => {
    const t = setup({ latencyMs: 120 });
    t.send(1);
    t.advance(119);
    expect(t.arrived).toEqual([]);
    t.advance(120);
    expect(t.arrived).toEqual([{ id: 1, at: 120 }]);
  });

  it('never reorders, however much jitter there is', () => {
    const t = setup({ latencyMs: 100, jitterMs: 90 });
    for (let i = 0; i < 50; i++) {
      t.advance(i * 16);
      t.send(i);
    }
    t.advance(5000);
    expect(t.arrived.map((a) => a.id)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    const delays = t.arrived.map((a) => a.at - a.id * 16);
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(10);
    expect(Math.max(...delays)).toBeLessThanOrEqual(190);
    expect(new Set(delays).size).toBeGreaterThan(5);
  });

  it('sends one item at a time at the bandwidth given', () => {
    // 1000 bytes at 80 kbit/s take 100 ms.
    const t = setup({ bandwidthKbps: 80 });
    t.send(1, 1000);
    t.send(2, 1000);
    t.advance(1000);
    expect(t.arrived.map((a) => a.at)).toEqual([100, 200]);
  });

  it('applies a changed bandwidth to what is still queued', () => {
    const t = setup({ bandwidthKbps: 8 });
    for (let i = 0; i < 3; i++) t.send(i, 1000);
    t.advance(500);
    t.state.link = cleanLink();
    t.shaper.poke();
    expect(t.arrived).toHaveLength(3);
  });

  it('drops the given share of droppable items, the same ones for the same seed', () => {
    const run = (seed: number) => {
      const t = setup({ lossPct: 20 }, seed);
      for (let i = 0; i < 2000; i++) t.send(i);
      return t;
    };
    const a = run(5);
    expect(a.shaper.dropped).toBeGreaterThan(320);
    expect(a.shaper.dropped).toBeLessThan(480);
    expect(run(5).arrived).toEqual(a.arrived);
    expect(run(6).arrived).not.toEqual(a.arrived);
  });

  it('never drops what may not be dropped', () => {
    const t = setup({ lossPct: 100 });
    t.send(1, 10, false);
    expect(t.arrived).toHaveLength(1);
  });

  it('holds everything during a stall, then releases it in order', () => {
    const t = setup({ latencyMs: 10 });
    t.state.stalled = true;
    t.send(1);
    t.advance(30);
    t.send(2);
    t.advance(2000);
    expect(t.arrived).toEqual([]);
    t.state.stalled = false;
    t.shaper.poke();
    expect(t.arrived.map((a) => a.id)).toEqual([1, 2]);
  });

  it('forgets what was in flight when the connection is cut', () => {
    const t = setup({ latencyMs: 100 });
    t.send(1);
    t.shaper.clear();
    t.advance(1000);
    expect(t.arrived).toEqual([]);
    expect(t.shaper.queuedBytes).toBe(0);
  });
});
