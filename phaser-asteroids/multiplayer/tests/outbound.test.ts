import { describe, expect, it } from 'vitest';
import type { SimEvent } from '../../src/core/game';
import {
  MAX_CARRIED_EVENTS,
  Outbound,
  PROBE_MS,
  SEND_GATE_BYTES,
  WINDOW_BUDGET_MS,
  type OutboundPolicy,
  type SnapshotOffer,
} from '../../src/net/server/outbound';

const TICK_MS = 1000 / 60;
const SNAPSHOT_BYTES = 1800;

const offerAt = (tick: number, events: SimEvent[] = [], bytes = SNAPSHOT_BYTES): SnapshotOffer => {
  const head = `{"t":"snap","tick":${tick}`;
  return { tick, body: head + ' '.repeat(Math.max(0, bytes - head.length - 10)), events, eventsJson: JSON.stringify(events) };
};

const tickOf = (frame: string): number => Number(/"tick":(\d+)/.exec(frame)?.[1]);
const eventsOf = (frame: string): SimEvent[] => JSON.parse(frame.slice(frame.lastIndexOf(',"ev":') + 6, -1)) as SimEvent[];
const shot = (player: number): SimEvent => ({ type: 'shot_fired', player });

/** An outbound on a transport that records what it was given; `buffered` is what the socket says is still waiting. */
function bench(policy: OutboundPolicy = 'fresh') {
  let now = 0;
  let buffered = 0;
  const frames: string[] = [];
  const out = new Outbound(policy, { send: (text) => void frames.push(text), buffered: () => buffered }, () => now);
  return {
    out,
    frames,
    snaps: () => frames.filter((f) => f.startsWith('{"t":"snap"')),
    setBuffered: (b: number) => (buffered = b),
    /** Runs server ticks [from, to): a snapshot offered every second tick, then the flush. */
    run(from: number, to: number, each?: (tick: number) => void) {
      for (let tick = from; tick < to; tick++) {
        now = tick * TICK_MS;
        if (tick % 2 === 0) out.offer(offerAt(tick, [shot(tick)]), tick);
        out.flush(tick);
        each?.(tick);
      }
    },
    at: (ms: number) => (now = ms),
  };
}

describe('outbound: lanes', () => {
  it('legacy writes every snapshot the moment it is offered, whatever the socket holds', () => {
    const b = bench('legacy');
    b.setBuffered(10 * SEND_GATE_BYTES);
    b.run(0, 60);
    expect(b.snaps().map(tickOf)).toEqual(Array.from({ length: 30 }, (_, i) => i * 2));
  });

  it('fresh on an open socket with no feedback writes every snapshot at once, byte for byte as legacy', () => {
    const fresh = bench('fresh');
    const legacy = bench('legacy');
    fresh.run(0, 60);
    legacy.run(0, 60);
    expect(fresh.frames).toEqual(legacy.frames);
  });

  it('holds snapshots while the socket is backed up and then writes only the newest, with every event it superseded', () => {
    const b = bench();
    b.run(0, 2);
    b.setBuffered(SEND_GATE_BYTES + 1);
    b.run(2, 20);
    expect(b.snaps().map(tickOf)).toEqual([0]);
    expect(b.out.stats.superseded).toBe(8);
    b.setBuffered(0);
    b.run(20, 21);
    const sent = b.snaps();
    expect(sent.map(tickOf)).toEqual([0, 20]);
    // The events of ticks 2..18 ride on tick 20's snapshot, in order, then its own.
    expect(eventsOf(sent[1] as string)).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20].map(shot));
  });

  it('carries at most a bounded number of superseded events, keeping the newest', () => {
    const b = bench();
    b.run(0, 1);
    b.setBuffered(SEND_GATE_BYTES + 1);
    b.run(1, 400);
    b.setBuffered(0);
    b.run(400, 401);
    const events = eventsOf(b.snaps().at(-1) as string);
    expect(events).toHaveLength(MAX_CARRIED_EVENTS);
    expect(events.at(-1)).toEqual(shot(400));
  });

  it('never holds or drops a reliable message, and keeps their order', () => {
    const b = bench();
    b.setBuffered(10 * SEND_GATE_BYTES);
    for (let i = 0; i < 50; i++) b.out.reliable(`{"t":"pong","c":${i},"tick":0}`);
    b.run(0, 10);
    expect(b.frames.filter((f) => f.startsWith('{"t":"pong"')).map((f) => JSON.parse(f).c)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(b.snaps()).toHaveLength(0);
  });

  it('ignores acknowledgements of snapshots it never sent', () => {
    const b = bench();
    b.run(0, 10);
    b.out.ack(1000);
    expect(b.out.view().feedback).toBe(false);
    expect(b.out.stats.acks).toBe(0);
    expect(b.out.view().inflight).toBe(5);
  });
});

describe('outbound: the delivery window', () => {
  it('stops at the base round trip plus the budget once acknowledgements stop, then probes', () => {
    const b = bench();
    // A clean path: each snapshot acknowledged 40 ms after it went.
    const sentAt = new Map<number, number>();
    b.run(0, 120, (tick) => {
      for (const f of b.snaps()) if (!sentAt.has(tickOf(f))) sentAt.set(tickOf(f), tick * TICK_MS);
      for (const [t, at] of sentAt) if (tick * TICK_MS - at >= 40) b.out.ack(t);
    });
    expect(b.out.view().baseRttMs).toBeLessThanOrEqual(50);
    const before = b.snaps().length;
    // Now nothing comes back for 3 s.
    b.run(120, 300);
    const during = b.snaps().length - before;
    const windowMs = (b.out.view().baseRttMs ?? 0) + WINDOW_BUDGET_MS;
    // About the window's worth at 30 Hz, then one probe every PROBE_MS.
    expect(during).toBeLessThanOrEqual(Math.ceil(windowMs / (2 * TICK_MS)) + 1 + Math.ceil(3000 / PROBE_MS));
    expect(b.out.stats.probes).toBeGreaterThanOrEqual(4);
  });
});

// --- a link with a hidden queue --------------------------------------------------------------------------------------------

interface LinkPlan {
  /** Bottleneck rate towards the client at time t (kbit/s). */
  kbps: (t: number) => number;
  /** One-way delays at time t (ms). */
  downMs: (t: number) => number;
  upMs: (t: number) => number;
  /** Nothing gets through either way in [from, to) (ms). */
  outage?: [number, number];
}

interface Arrival {
  tick: number;
  at: number;
  /** How old the state was when it arrived (ms since its tick). */
  age: number;
}

/**
 * The server, one connection and a link whose queue the server cannot see (as with a big kernel send buffer or a router):
 * the socket always says nothing is waiting. Snapshots cross a FIFO bottleneck and a delay; the client acknowledges the newest
 * snapshot with its next input batch (every two ticks) and that crosses the upward delay.
 */
function simulate(policy: OutboundPolicy, plan: LinkPlan, seconds: number): { arrivals: Arrival[]; out: Outbound } {
  let now = 0;
  const queue: Array<{ tick: number; left: number }> = [];
  const flying: Array<{ tick: number; at: number }> = [];
  const acks: Array<{ tick: number; at: number }> = [];
  const arrivals: Arrival[] = [];
  const out = new Outbound(policy, { send: (text) => void queue.push({ tick: tickOf(text), left: text.length }), buffered: () => 0 }, () => now);
  const down = (t: number): boolean => !plan.outage || t < plan.outage[0] || t >= plan.outage[1];
  let newest = -1;
  let acked = -1;
  let nextTick = 0;
  let tick = 0;
  let nextBatch = 0;
  for (now = 0; now < seconds * 1000; now++) {
    // The bottleneck sends for one millisecond.
    let budget = down(now) ? plan.kbps(now) / 8 : 0;
    while (budget > 0 && queue.length) {
      const head = queue[0] as { tick: number; left: number };
      const used = Math.min(budget, head.left);
      head.left -= used;
      budget -= used;
      if (head.left <= 0) {
        queue.shift();
        flying.push({ tick: head.tick, at: now + plan.downMs(now) });
      }
    }
    for (let i = flying.length - 1; i >= 0; i--) {
      const f = flying[i] as { tick: number; at: number };
      if (f.at > now || !down(now)) continue;
      flying.splice(i, 1);
      arrivals.push({ tick: f.tick, at: now, age: now - f.tick * TICK_MS });
      newest = Math.max(newest, f.tick);
    }
    // The client's input batch, every two ticks, carries the newest tick it has.
    if (now >= nextBatch) {
      nextBatch += 2 * TICK_MS;
      if (newest > acked) {
        acked = newest;
        acks.push({ tick: newest, at: now + plan.upMs(now) });
      }
    }
    for (let i = acks.length - 1; i >= 0; i--) {
      const a = acks[i] as { tick: number; at: number };
      if (a.at > now || !down(now)) continue;
      acks.splice(i, 1);
      out.ack(a.tick);
    }
    if (now >= nextTick) {
      if (tick % 2 === 0) out.offer(offerAt(tick), tick);
      out.flush(tick);
      tick++;
      nextTick += TICK_MS;
    }
  }
  return { arrivals, out };
}

const window = (arrivals: Arrival[], fromMs: number, toMs: number): Arrival[] => arrivals.filter((a) => a.at >= fromMs && a.at < toMs);
const maxAge = (list: Arrival[]): number => Math.max(0, ...list.map((a) => a.age));
const rate = (list: Arrival[], seconds: number): number => list.length / seconds;
const constant = (v: number) => () => v;

describe('outbound on a link slower than the game', () => {
  // The game needs 30 x 1.8 KB = 432 kbit/s; this link carries 250.
  const slow: LinkPlan = { kbps: constant(250), downMs: constant(20), upMs: constant(20) };

  it('legacy: the queue grows without bound and the state arrives ever older', () => {
    const { arrivals } = simulate('legacy', slow, 40);
    expect(maxAge(window(arrivals, 35_000, 40_000))).toBeGreaterThan(10_000);
  });

  it('fresh: snapshots arrive no older than the round trip plus the budget, as fast as the link carries them', () => {
    const { arrivals, out } = simulate('fresh', slow, 40);
    const late = window(arrivals, 5000, 40_000);
    expect(maxAge(late)).toBeLessThan(40 + WINDOW_BUDGET_MS + 150);
    // The link carries ~17 snapshots a second; at least most of that is used.
    expect(rate(late, 35)).toBeGreaterThan(10);
    expect(rate(late, 35)).toBeLessThanOrEqual(17.5);
    expect(out.stats.superseded).toBeGreaterThan(200);
  });

  it('fresh: back to 30 a second and fresh within two seconds of the bandwidth returning', () => {
    const plan: LinkPlan = { kbps: (t) => (t < 20_000 ? 150 : 5000), downMs: constant(20), upMs: constant(20) };
    const { arrivals, out } = simulate('fresh', plan, 30);
    const after = window(arrivals, 22_000, 30_000);
    expect(maxAge(after)).toBeLessThan(100);
    expect(rate(after, 8)).toBeGreaterThan(29);
    expect(out.view().intervalTicks).toBe(2);
    // And under the restriction itself: bounded by the base round trip there (40 ms, plus 96 ms to send one snapshot at
    // 150 kbit/s, plus up to 33 ms for the client's next batch) and the budget, plus one more snapshot's sending and batch wait.
    const base = 40 + 96 + 33;
    expect(maxAge(window(arrivals, 3000, 20_000))).toBeLessThan(base + WINDOW_BUDGET_MS + 96 + 33);
  });

  it('legacy: still delivering the old backlog long after the bandwidth returns', () => {
    const plan: LinkPlan = { kbps: (t) => (t < 20_000 ? 150 : 1000), downMs: constant(20), upMs: constant(20) };
    const { arrivals } = simulate('legacy', plan, 30);
    expect(maxAge(window(arrivals, 25_000, 30_000))).toBeGreaterThan(5000);
  });

  it('fresh: a sudden collapse to a tenth of the need stays bounded, at the slowest rate', () => {
    const plan: LinkPlan = { kbps: (t) => (t < 5000 ? 5000 : 45), downMs: constant(30), upMs: constant(30) };
    const { arrivals, out } = simulate('fresh', plan, 30);
    expect(maxAge(window(arrivals, 8000, 30_000))).toBeLessThan(60 + WINDOW_BUDGET_MS + PROBE_MS + 400);
    // 150 at full speed in the first 5 s, then about what 45 kbit/s carries (78 in 25 s).
    expect(out.stats.sent).toBeLessThan(150 + 100);
  });
});

describe('outbound on a link that only gets longer', () => {
  it('a jump from 40 to 520 ms round trip costs a moment, not a lasting cut in the rate', () => {
    const plan: LinkPlan = { kbps: constant(5000), downMs: (t) => (t < 10_000 ? 20 : 260), upMs: (t) => (t < 10_000 ? 20 : 260) };
    const { arrivals, out } = simulate('fresh', plan, 25);
    const settled = window(arrivals, 15_000, 25_000);
    expect(rate(settled, 10)).toBeGreaterThan(29);
    expect(maxAge(settled)).toBeLessThan(300);
    expect(out.view().baseRttMs).toBeGreaterThan(480);
    // The transition: the longest gap between arrivals after the jump stays under a second.
    const after = window(arrivals, 10_000, 15_000);
    const gaps = after.slice(1).map((a, i) => a.at - (after[i] as Arrival).at);
    expect(Math.max(...gaps)).toBeLessThan(1000);
  });

  it('a path 50 to 100 ms longer, too little to look like a new path at once, is taken up too (the lab\'s 80 ms step)', () => {
    let seed = 11;
    const jitter = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 16 - 8;
    const plan: LinkPlan = { kbps: constant(5000), downMs: (t) => (t < 8000 ? 10 : 55) + jitter(), upMs: (t) => (t < 8000 ? 10 : 55) + jitter() };
    const { arrivals, out } = simulate('fresh', plan, 25);
    expect(rate(window(arrivals, 15_000, 25_000), 10)).toBeGreaterThan(29);
    expect(maxAge(window(arrivals, 15_000, 25_000))).toBeLessThan(200);
    expect(out.view().baseRttMs).toBeGreaterThan(90);
    // Found by a drain or two, not by draining every few seconds from then on.
    expect(out.stats.drains).toBeLessThanOrEqual(2);
  });

  it('a shorter path is taken up at once', () => {
    const plan: LinkPlan = { kbps: constant(5000), downMs: (t) => (t < 5000 ? 150 : 20), upMs: (t) => (t < 5000 ? 150 : 20) };
    const { arrivals, out } = simulate('fresh', plan, 12);
    expect(out.view().baseRttMs).toBeLessThan(80);
    expect(rate(window(arrivals, 7000, 12_000), 5)).toBeGreaterThan(29);
  });
});

describe('outbound through an outage', () => {
  const outage: LinkPlan = { kbps: constant(400), downMs: constant(20), upMs: constant(20), outage: [10_000, 15_000] };

  it('fresh: queues only the window and a few probes, so the state is fresh again within a second of the link returning', () => {
    const { arrivals } = simulate('fresh', outage, 25);
    const after = window(arrivals, 16_000, 25_000);
    expect(maxAge(after)).toBeLessThan(200);
    expect(rate(after, 9)).toBeGreaterThan(20);
  });

  it('legacy: the five seconds queued during the outage arrive, oldest first, long after it', () => {
    const { arrivals } = simulate('legacy', outage, 25);
    expect(maxAge(window(arrivals, 18_000, 25_000))).toBeGreaterThan(3000);
  });
});

describe('outbound on a clean, jittery link', () => {
  it('keeps the full rate', () => {
    let seed = 7;
    const jitter = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 30;
    const plan: LinkPlan = { kbps: constant(5000), downMs: () => 40 + jitter(), upMs: () => 40 + jitter() };
    const { arrivals, out } = simulate('fresh', plan, 20);
    expect(rate(window(arrivals, 2000, 20_000), 18)).toBeGreaterThan(29);
    expect(out.stats.slowdowns).toBe(0);
  });
});
