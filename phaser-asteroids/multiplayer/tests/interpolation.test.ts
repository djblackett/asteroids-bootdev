import { describe, expect, it } from 'vitest';
import { SCREEN_WIDTH } from '../../src/core/constants';
import { UFO_STATS } from '../../src/core/ufo';
import {
  INTERPOLATION_STRATEGIES,
  INTERPOLATION_STRATEGY_NAMES,
  Interpolator,
  resolveInterpolation,
} from '../../src/net/client/interpolation';
import { ServerClock, SnapshotBuffer, lerp, lerpAngle } from '../../src/net/client/timeline';
import type { DecodedSnapshot, NetAsteroid, NetShip, NetShot, NetUfo } from '../../src/net/snapshotCodec';

const TICK_MS = 1000 / 60;

interface World {
  ships?: Array<Partial<NetShip> & { playerNumber: number; x: number; y: number }>;
  asteroids?: Array<{ id: number; x: number; y: number }>;
  shots?: Array<{ id: number; x: number; y: number; vx: number; vy: number; owner?: number }>;
  ufos?: Array<{ id: number; x: number; y: number; type?: 'large' | 'small' }>;
}

function snapshot(tick: number, w: World, round = 1): DecodedSnapshot {
  return {
    tick,
    round,
    ack: -1,
    idle: 0,
    me: null,
    over: false,
    time: tick / 60,
    ships: (w.ships ?? []).map((s): NetShip => ({ color: 0, rotation: 0, lives: 3, score: 0, flags: 0, boostTimer: 0, ...s })),
    asteroids: (w.asteroids ?? []).map(
      (a): NetAsteroid => ({ ...a, radius: 40, archetype: 'standard', hitPoints: 1, maxHitPoints: 1, dying: false, deathTimer: 0, hitFlashTimer: 0 }),
    ),
    shots: (w.shots ?? []).map((s): NetShot => ({ owner: 2, charged: false, ...s })),
    ufos: (w.ufos ?? []).map((u): NetUfo => ({ type: 'large', blink: false, ...u })),
    ufoShots: [],
    powerups: [],
    lasers: [],
    pickupFlashes: [],
    volatileFlashes: [],
    lightningFlashes: [],
    shake: 0,
    slow: 0,
    comboCount: 0,
    banner: null,
    events: [],
  };
}

/** A client receiving `world(tick)` every 2 ticks after `latencyMs`, except inside `gaps` (held, then delivered together). */
function feed(strategy: string, world: (tick: number) => World, options: { ticks: number; latencyMs?: number; gaps?: Array<[number, number]>; jitter?: (n: number) => number } = { ticks: 120 }) {
  const clock = new ServerClock();
  const buffer = new SnapshotBuffer();
  const interpolator = new Interpolator(buffer, clock, strategy);
  interpolator.record = true;
  const arrivals: Array<{ at: number; snap: DecodedSnapshot }> = [];
  let last = 0;
  for (let tick = 2, n = 0; tick <= options.ticks; tick += 2, n++) {
    let at = tick * TICK_MS + (options.latencyMs ?? 20) + (options.jitter?.(n) ?? 0);
    for (const [start, end] of options.gaps ?? []) if (at >= start && at < end) at = end;
    at = Math.max(at, last);
    last = at;
    arrivals.push({ at, snap: snapshot(tick, world(tick)) });
  }
  let next = 0;
  const deliver = (now: number): void => {
    while (next < arrivals.length && (arrivals[next] as { at: number }).at <= now) {
      const { snap, at } = arrivals[next++] as { at: number; snap: DecodedSnapshot };
      clock.observe(snap.tick, at);
      interpolator.observe(snap.tick, at);
      buffer.push(snap);
    }
  };
  return { clock, buffer, interpolator, deliver };
}

/** The original `OnlineGame` interpolation, verbatim in its rules, as the reference `fixed` must reproduce. */
function original(buffer: SnapshotBuffer, renderTick: number, myShip: number | null) {
  const bracket = buffer.bracket(renderTick);
  if (!bracket) return null;
  const { from, to, alpha } = bracket;
  const before = new Map(from.ships.map((s) => [s.playerNumber, s]));
  const ships = to.ships.map((s) => {
    const old = before.get(s.playerNumber);
    if (s.playerNumber === myShip || !old || Math.hypot(old.x - s.x, old.y - s.y) > 150) return { x: s.x, y: s.y, r: s.rotation };
    return { x: lerp(old.x, s.x, alpha), y: lerp(old.y, s.y, alpha), r: lerpAngle(old.rotation, s.rotation, alpha) };
  });
  const asteroidsBefore = new Map(from.asteroids.map((a) => [a.id, a]));
  const asteroids = to.asteroids.map((a) => {
    const old = asteroidsBefore.get(a.id);
    const near = old && Math.hypot(old.x - a.x, old.y - a.y) < 150;
    return { x: near ? lerp(old.x, a.x, alpha) : a.x, y: near ? lerp(old.y, a.y, alpha) : a.y };
  });
  const movers = <T extends { id: number; x: number; y: number }>(a: readonly T[], b: readonly T[]) => {
    const m = new Map(a.map((e) => [e.id, e]));
    return b.map((e) => {
      const old = m.get(e.id);
      if (!old || Math.hypot(old.x - e.x, old.y - e.y) > 150) return { x: e.x, y: e.y };
      return { x: lerp(old.x, e.x, alpha), y: lerp(old.y, e.y, alpha) };
    });
  };
  return { ships, asteroids, shots: movers(from.shots, to.shots).filter((_, i) => to.shots[i]?.owner !== myShip), ufos: movers(from.ufos, to.ufos) };
}

/** A busy world: a ship weaving and respawning, a ship that stops and then hurries (catch-up), steady asteroids, shots born and dying. */
function busy(tick: number): World {
  const weave = { playerNumber: 2, x: 300 + 5 * tick, y: 300 + 80 * Math.sin(tick / 9), rotation: (tick * 7) % 360 };
  const respawned = tick > 70 ? { playerNumber: 3, x: 320, y: 360, lives: 2 } : { playerNumber: 3, x: 900 - 4 * tick, y: 500, lives: 3 };
  const waited = Math.min(tick, 40) + Math.max(0, Math.min(tick - 60, 20)) * 2;
  return {
    ships: [{ playerNumber: 1, x: 100, y: 100 }, weave, respawned, { playerNumber: 4, x: 200 + 5 * waited, y: 600 }],
    asteroids: [
      { id: 1, x: 50 + 1.5 * tick, y: 80 + 0.7 * tick },
      ...(tick < 50 ? [{ id: 2, x: 700 - tick, y: 300 }] : [{ id: 3, x: 650, y: 300 + tick - 50 }]),
    ],
    shots: tick % 30 < 20 ? [{ id: 10 + Math.floor(tick / 30), x: 400 + 8.3 * (tick % 30), y: 200, vx: 500, vy: 0 }] : [],
    ufos: [{ id: 5, x: 600 + 2 * tick, y: 650 }],
  };
}

describe('interpolation strategies', () => {
  it('fixed reproduces the original algorithm exactly, through births, respawns, a stop-and-hurry ship and an underrun', () => {
    const { clock, buffer, interpolator, deliver } = feed('fixed', busy, { ticks: 120, gaps: [[1200, 1500]] });
    let compared = 0;
    for (let now = 0; now < 2200; now += 1000 / 57) {
      deliver(now);
      const world = interpolator.render(now, 1);
      if (!world) continue;
      const reference = original(buffer, clock.serverTick(now) - 6, 1);
      expect(reference).not.toBeNull();
      expect(world.ships.map((s) => ({ x: s.drawX, y: s.drawY, r: s.rotation }))).toEqual(reference?.ships);
      expect(world.asteroids.map((a) => ({ x: a.x, y: a.y }))).toEqual(reference?.asteroids);
      expect(world.shots.map((s) => ({ x: s.x, y: s.y }))).toEqual(reference?.shots);
      expect(world.ufos.map((u) => ({ x: u.x, y: u.y }))).toEqual(reference?.ufos);
      compared++;
    }
    expect(compared).toBeGreaterThan(100);
  });

  it('every strategy has the same steady picture on a healthy link: asteroids and shots where they are, no extrapolation', () => {
    for (const name of INTERPOLATION_STRATEGY_NAMES) {
      const { interpolator, deliver } = feed(name, busy, { ticks: 120 });
      for (let now = 0; now < 2000; now += TICK_MS) {
        deliver(now);
        const world = interpolator.render(now, 1);
        if (!world || now < 400) continue;
        const info = interpolator.info!;
        expect(info.beyondTicks, name).toBe(0);
        expect(info.extrapolating || info.holding, name).toBe(false);
        expect(info.delayTicks, name).toBeGreaterThanOrEqual(5.99);
        expect(info.delayTicks, name).toBeLessThan(7.5);
        const a = world.asteroids.find((x) => x.id === 1)!;
        const t = info.renderTick;
        expect(Math.hypot(a.x - (50 + 1.5 * t), a.y - (80 + 0.7 * t)), name).toBeLessThan(0.01);
      }
    }
  });

  it('extrapolation carries steady motion on for its bound, then holds; ships are held sooner than asteroids', () => {
    // Asteroids' bound cut to 500 ms so this gap outlasts it.
    const { interpolator, deliver } = feed('hybrid:asteroid=500', busy, { ticks: 120, gaps: [[1000, 1700]] });
    const seen: Array<{ beyond: number; tick: number; ax: number; mode: string; ship: string }> = [];
    for (let now = 0; now < 1650; now += TICK_MS) {
      deliver(now);
      const world = interpolator.render(now, 1);
      if (!world) continue;
      const info = interpolator.info!;
      if (info.beyondTicks <= 0) continue;
      const a = info.entities!.find((e) => e.kind === 'asteroid' && e.id === 1)!;
      const s = info.entities!.find((e) => e.kind === 'ship' && e.id === 2)!;
      seen.push({ beyond: info.beyondTicks, tick: info.renderTick, ax: a.x, mode: a.mode, ship: s.mode });
    }
    expect(seen.length).toBeGreaterThan(20);
    expect(seen.some((f) => f.beyond > 30)).toBe(true);
    for (const f of seen) {
      // Asteroid 1 moves 1.5 px a tick: carried on exactly, up to 500 ms (30 ticks), then held there.
      expect(f.mode).toBe(f.beyond > 30 ? 'held' : 'extrap');
      expect(f.ax).toBeCloseTo(50 + 1.5 * (f.tick - f.beyond + Math.min(f.beyond, 30)), 6);
      // Ships only 100 ms.
      expect(f.ship).toBe(f.beyond > 6 ? 'held' : 'extrap');
    }
  });

  it('a UFO wrapping round the screen slides the short way with aware tracking, and jumps with the original rules', () => {
    const r = UFO_STATS.large.radius;
    const period = SCREEN_WIDTH + 2 * r;
    const ufo = (tick: number): World => ({ ufos: [{ id: 7, x: ((SCREEN_WIDTH - 60 + 4 * tick + r) % period) - r, y: 300 }] });
    for (const [name, maxStep] of [
      ['fixed', period],
      ['velocity', 5],
    ] as const) {
      const { interpolator, deliver } = feed(name, ufo, { ticks: 120 });
      let previous: number | null = null;
      let largest = 0;
      for (let now = 0; now < 2000; now += TICK_MS) {
        deliver(now);
        const world = interpolator.render(now, null);
        if (!world) continue;
        const x = (world.ufos[0] as NetUfo).x;
        if (previous !== null) largest = Math.max(largest, Math.abs(x - previous) > period / 2 ? period - Math.abs(x - previous) : Math.abs(x - previous));
        if (previous !== null && name === 'fixed') largest = Math.max(largest, Math.abs(x - previous));
        previous = x;
      }
      if (name === 'fixed') expect(largest).toBeGreaterThan(SCREEN_WIDTH);
      else expect(largest).toBeLessThanOrEqual(maxStep);
    }
  });

  it('a new shot starts on its own path at the time drawn, instead of a snapshot ahead', () => {
    const shot = (tick: number): World => (tick >= 21 ? { shots: [{ id: 3, x: 100 + (500 / 60) * (tick - 21), y: 50, vx: 500, vy: 0 }] } : {});
    for (const name of ['fixed', 'velocity']) {
      const { interpolator, deliver } = feed(name, shot, { ticks: 60 });
      let worst = 0;
      for (let now = 0; now < 1000; now += TICK_MS / 3) {
        deliver(now);
        const world = interpolator.render(now, null);
        const s = world?.shots[0];
        if (!s || !interpolator.info) continue;
        const truth = 100 + (500 / 60) * (interpolator.info.renderTick - 21);
        worst = Math.max(worst, Math.abs(s.x - truth));
      }
      if (name === 'fixed') expect(worst).toBeGreaterThan(8);
      else expect(worst).toBeLessThan(0.01);
    }
  });

  it('adaptive delay grows with uneven arrivals, only by slowing the clock, stays within its bounds, and ignores a long silence', () => {
    const steady = (tick: number): World => ({ asteroids: [{ id: 1, x: tick, y: 0 }] });
    const jittery = feed('adaptive', steady, { ticks: 600, jitter: (n) => ((n * 7919) % 13) * 9 });
    const silent = feed('adaptive', steady, { ticks: 600, gaps: [[3000, 5000]] });
    for (const [label, run, low, high] of [
      ['jittery', jittery, 7.5, 15],
      ['silence', silent, 5.99, 7.2],
    ] as const) {
      let previous: { now: number; tick: number } | null = null;
      for (let now = 0; now < 9800; now += TICK_MS) {
        run.deliver(now);
        const world = run.interpolator.render(now, null);
        if (!world) continue;
        const tick = run.interpolator.info!.renderTick;
        if (previous && now > 1000) {
          const rate = (tick - previous.tick) / ((now - previous.now) / TICK_MS);
          // Never a step: the drawn clock runs between 0.9 and 1.05 of real time (or waits a resync, which a jitter never causes).
          expect(rate, label).toBeGreaterThan(0.899);
          expect(rate, label).toBeLessThan(1.051);
        }
        previous = { now, tick };
      }
      const delay = run.interpolator.info!.delayTicks;
      expect(delay, label).toBeGreaterThanOrEqual(low);
      expect(delay, label).toBeLessThanOrEqual(high);
    }
  });

  it('elastic never draws past the newest snapshot, and works off the delay a short silence added', () => {
    const steady = (tick: number): World => ({ asteroids: [{ id: 1, x: tick, y: 0 }] });
    const { interpolator, deliver } = feed('elastic', steady, { ticks: 600, gaps: [[2000, 2300]] });
    let largest = 0;
    let previous: number | null = null;
    for (let now = 0; now < 9000; now += TICK_MS) {
      deliver(now);
      const world = interpolator.render(now, null);
      if (!world) continue;
      const info = interpolator.info!;
      expect(info.beyondTicks).toBe(0);
      largest = Math.max(largest, info.delayTicks);
      const x = (world.asteroids[0] as NetAsteroid).x;
      // Moves 1 px a tick: never backwards, never more than 1.25 px a tick of real time.
      if (previous !== null) {
        expect(x).toBeGreaterThanOrEqual(previous - 1e-9);
        expect(x - previous).toBeLessThanOrEqual(1.25 + 1e-6);
      }
      previous = x;
    }
    // The 300 ms silence less the 80 ms the clock had in hand: about 13 ticks added to the 6.
    expect(largest).toBeGreaterThan(15);
    expect(interpolator.info!.delayTicks).toBeLessThan(7.5);
  });

  it('smoothing fades an extrapolation error out, never beyond its snap limit, and changes nothing while no snapshot is late', () => {
    // Asteroid 1 is steady until the gap, then turns: extrapolation overshoots and new snapshots correct it.
    const turning = (tick: number): World => ({ asteroids: [{ id: 1, x: 100 + 2 * Math.min(tick, 66) + (tick > 66 ? 0 : 0), y: 300 + 3 * Math.max(0, tick - 66) }] });
    const plain = feed('extrapolate', turning, { ticks: 160, gaps: [[1100, 1350]] });
    const smooth = feed('smooth', turning, { ticks: 160, gaps: [[1100, 1350]] });
    let jumpPlain = 0;
    let jumpSmooth = 0;
    let lastPlain: NetAsteroid | null = null;
    let lastSmooth: NetAsteroid | null = null;
    for (let now = 0; now < 2600; now += TICK_MS) {
      plain.deliver(now);
      smooth.deliver(now);
      const a = plain.interpolator.render(now, null)?.asteroids[0];
      const b = smooth.interpolator.render(now, null)?.asteroids[0];
      if (!a || !b) continue;
      expect(smooth.interpolator.info!.smoothingPx).toBeLessThanOrEqual(INTERPOLATION_STRATEGIES.smooth.smoothingSnapPx);
      if (now < 1100 || now > 2300) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(0.05);
      if (lastPlain && lastSmooth) {
        jumpPlain = Math.max(jumpPlain, Math.hypot(a.x - lastPlain.x, a.y - lastPlain.y));
        jumpSmooth = Math.max(jumpSmooth, Math.hypot(b.x - lastSmooth.x, b.y - lastSmooth.y));
      }
      lastPlain = a;
      lastSmooth = b;
    }
    expect(jumpPlain).toBeGreaterThan(20);
    expect(jumpSmooth).toBeLessThan(jumpPlain / 2);
  });

  it('after a bad spell the adaptive delay comes all the way back to the original 100 ms', () => {
    // 4 s of 40±40 ms jitter, then 12 s of a steady link.
    let r = 7;
    const rng = (): number => ((r = (r * 16807) % 2147483647) / 2147483647);
    const { interpolator, deliver } = feed('hybrid', busy, { ticks: 960, jitter: (n) => (n < 120 ? 40 * (rng() * 2 - 1) + 40 : 0) });
    let longest = 0;
    for (let now = 0; now < 16000; now += TICK_MS) {
      deliver(now);
      interpolator.render(now, null);
      const info = interpolator.info;
      if (info && now < 4500) longest = Math.max(longest, info.delayTicks);
    }
    expect(longest).toBeGreaterThan(7.5);
    expect(interpolator.info!.delayTicks).toBeLessThan(6.1);
  });

  it('catch-up keeps a ship on the path it flew: it waits at the newest snapshot, then hurries back into step', () => {
    // Ship 2 weaves at 5 px a tick. A 400 ms gap: everything else is carried on or held, ship 2 waits and then plays its path at 1.5x.
    const { interpolator, deliver } = feed('lagged', busy, { ticks: 160, gaps: [[1000, 1400]] });
    let previous: { x: number; y: number } | null = null;
    let largestLag = 0;
    let behindFrames = 0;
    for (let now = 0; now < 2700; now += TICK_MS) {
      deliver(now);
      if (!interpolator.render(now, 1)) continue;
      const info = interpolator.info!;
      const e = info.entities!.find((x) => x.kind === 'ship' && x.id === 2)!;
      expect(e.mode === 'extrap' || e.mode === 'held').toBe(false);
      // Always somewhere on its path (x = 300 + 5 t gives t), never past the newest snapshot.
      const t = (e.x - 300) / 5;
      expect(t).toBeLessThanOrEqual(info.newestTick + 1e-6);
      expect(Math.abs(e.y - (300 + 80 * Math.sin(t / 9)))).toBeLessThan(1.5);
      // Never faster than 1.5x its own speed (5 px a tick, one tick a frame).
      if (previous) expect(Math.hypot(e.x - previous.x, e.y - previous.y)).toBeLessThan(1.5 * Math.hypot(5, 80 / 9) + 0.5);
      previous = e;
      if (e.mode === 'behind') behindFrames++;
      largestLag = Math.max(largestLag, e.lagMs);
      expect(e.lagMs).toBeLessThanOrEqual(INTERPOLATION_STRATEGIES.lagged.catchUpMaxMs);
    }
    expect(behindFrames).toBeGreaterThan(20);
    expect(largestLag).toBeGreaterThan(200);
    expect(interpolator.info!.lagMs).toBe(0);
  });

  it('reads settings for the lab, and refuses what it does not understand', () => {
    const s = resolveInterpolation('hybrid:ship=0,smoothingMs=0,curve.ufo=hermite,waitBeyondTicks=2,catchUp.ship=0.5');
    expect(s.extrapolateMs.ship).toBe(0);
    expect(s.smoothingMs).toBe(0);
    expect(s.curve.ufo).toBe('hermite');
    expect(s.waitBeyondTicks).toBe(2);
    expect(s.catchUp.ship).toBe(0.5);
    expect(INTERPOLATION_STRATEGIES.hybrid.extrapolateMs.ship).toBe(100);
    expect(INTERPOLATION_STRATEGIES.hybrid.catchUp.ship).toBe(0);
    expect(INTERPOLATION_STRATEGIES.hybrid.curve.ship).toBe('linear');
    expect(() => resolveInterpolation('nope')).toThrow();
    expect(() => resolveInterpolation('fixed:colour=red')).toThrow();
  });

  it('never writes to the snapshots it reads', () => {
    for (const name of INTERPOLATION_STRATEGY_NAMES) {
      const { buffer, interpolator, deliver } = feed(name, busy, { ticks: 120, gaps: [[1000, 1400]] });
      for (let now = 0; now < 2200; now += TICK_MS) {
        deliver(now);
        const before = JSON.stringify(buffer.snapshots);
        interpolator.render(now, 1);
        expect(JSON.stringify(buffer.snapshots), name).toBe(before);
      }
    }
  });
});
