/**
 * Ship-versus-ship lag compensation (docs/multiplayer-combat.md). The demonstrated problem: a shooter's screen draws the other ship
 * about 150-400 ms in the past, so a shot or beam that hits it on screen missed on the server, every time, against a ship crossing
 * at full speed. The server now judges a shot against where the target was when the shooter's screen showed it, up to a cap.
 *
 * The central property is exact: a shot with view lag L (within the cap) has precisely the outcome, on the same tick, of a shot
 * fired with no compensation at a target whose whole path is L ticks later. Beyond the cap, or with a forged view, it is the cap.
 */
import { describe, expect, it } from 'vitest';
import { getForwardVector } from '../../src/core/math';
import { encodeInput } from '../../src/net/protocol';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { COMPENSATION_NAMES, DEFAULT_LAG_COMPENSATION, compensationName, parseCompensation, shipRewindOf, type LagCompensation } from '../../src/net/server/compensation';
import { makeServer, playing, quiet, rockAt, shipOf, type FakeClient } from './harness';
import { parseClientMessage } from '../../src/net/protocol';

const RANGE = 240;
const SPEED = 5; // px per tick: a ship at full speed
const CROSS_AT = 60; // the tick the (unshifted) target crosses the line of fire

interface Trial {
  /** The tick the trigger is pulled. */
  fire: number;
  weapon: 'shot' | 'laser';
  compensation: LagCompensation | null;
  /** The target's path runs this many ticks late (the reference for a rewind). */
  shift?: number;
  /**
   * What the shooter's client reports as the tick it was looking at: `lag` ticks behind the step the server plays the command in
   * (the snapshot of tick k shows the world after step k), or a fixed (forged) tick.
   */
  view?: { lag: number } | { tick: number };
  /** The target holds still in the line of fire (instead of crossing it). */
  still?: boolean;
  /** The target is put somewhere new at this tick: by a respawn, or (for comparison) by simply being moved. */
  moveAt?: { tick: number; how: 'respawn' | 'teleport' };
}

/** The tick the target was first hit, or null. */
function run(t: Trial): { hitAt: number | null; viewLag: number | undefined } {
  const l = playing(2, 'versus', makeServer({ lagCompensation: t.compensation }));
  quiet(l.sim);
  const [a, b] = l.clients as [FakeClient, FakeClient];
  const shooter = shipOf(l, a);
  const target = shipOf(l, b);
  shooter.position = { x: 640, y: 160 };
  shooter.velocity = { x: 0, y: 0 };
  shooter.isRespawning = false;
  target.isRespawning = false;
  const f = getForwardVector(shooter.rotation);
  const side = { x: -f.y, y: f.x };
  const shift = t.shift ?? 0;
  const lives = target.lives;
  let moved = false;
  let viewLag: number | undefined;
  for (let tick = 0; tick < t.fire + 60; tick++) {
    let respawn = false;
    if (t.moveAt && tick === t.moveAt.tick) {
      moved = true;
      // An asteroid takes a life and the ship respawns somewhere else; or the test simply moves it there.
      if (t.moveAt.how === 'respawn') respawn = true;
      else target.position = { x: 100, y: 650 };
    }
    if (respawn) rockAt(l.sim, target.position.x, target.position.y);
    if (!moved) {
      const d = t.still ? 0 : SPEED * (tick - CROSS_AT - shift);
      target.position = { x: shooter.position.x + f.x * RANGE + side.x * d, y: shooter.position.y + f.y * RANGE + side.y * d };
    }
    target.velocity = { x: 0, y: 0 };
    const input: PlayerInput = { ...NO_INPUT, ...(tick === t.fire ? (t.weapon === 'shot' ? { shoot: true } : { laser: true }) : {}) };
    const view = t.view === undefined ? undefined : 'tick' in t.view ? t.view.tick : l.room.tickCount + 1 - t.view.lag;
    a.send({ t: 'in', s: a.seq++, c: [encodeInput(input)], ...(view !== undefined ? { v: view } : {}) });
    l.server.tick();
    if (respawn) {
      // Its protection lifted, so only the rewind decides; the life it lost is not the hit being looked for.
      expect(target.lives).toBe(lives - 1);
      l.sim.asteroids.length = 0;
      target.isRespawning = false;
      target.respawnTimer = 0;
      target.lives = lives;
    }
    if (tick === t.fire) viewLag = l.sim.viewLags[l.sim.players.indexOf(shooter)];
    if (target.lives < lives) return { hitAt: tick, viewLag };
  }
  return { hitAt: null, viewLag };
}

const REWIND_250 = parseCompensation('rewind:250') as LagCompensation;
const FIRES = Array.from({ length: 40 }, (_, i) => 20 + i);

describe('lag compensation: ship targets judged where the shooter saw them', () => {
  it('reports the view lag the client sent, as ticks behind the server', () => {
    expect(run({ fire: 30, weapon: 'shot', compensation: REWIND_250, view: { lag: 12 } }).viewLag).toBe(12);
    // Nothing reported (an older client): no rewind.
    expect(run({ fire: 30, weapon: 'shot', compensation: REWIND_250 }).viewLag).toBe(0);
  });

  it('the demonstrated problem: with no compensation a shot fired at the drawn position of a crossing ship never lands', () => {
    // On the shooter's screen the target runs 12 ticks (200 ms) late; the shots that would hit that target...
    const seen = FIRES.filter((fire) => run({ fire, weapon: 'shot', compensation: null, shift: 12 }).hitAt !== null);
    expect(seen.length).toBeGreaterThan(0);
    // ...all miss the real one.
    for (const fire of seen) expect(run({ fire, weapon: 'shot', compensation: null, view: { lag: 12 } }).hitAt, `fire ${fire}`).toBeNull();
  });

  it('a shot within the cap has exactly the outcome of a shot at the target as the shooter saw it', () => {
    let hits = 0;
    for (const fire of FIRES) {
      const rewound = run({ fire, weapon: 'shot', compensation: REWIND_250, view: { lag: 12 } }).hitAt;
      const seen = run({ fire, weapon: 'shot', compensation: null, shift: 12 }).hitAt;
      expect(rewound, `fire ${fire}`).toBe(seen);
      if (rewound !== null) hits++;
    }
    expect(hits).toBeGreaterThan(0);
  });

  it('a beam within the cap likewise', () => {
    let hits = 0;
    for (const fire of [60, 64, 68, 72, 76, 80, 84]) {
      const rewound = run({ fire, weapon: 'laser', compensation: REWIND_250, view: { lag: 12 } }).hitAt;
      const seen = run({ fire, weapon: 'laser', compensation: null, shift: 12 }).hitAt;
      expect(rewound, `fire ${fire}`).toBe(seen);
      if (rewound !== null) hits++;
    }
    expect(hits).toBeGreaterThan(0);
  });

  it('never reaches back further than the cap, whether the lag is real or the reported tick is forged', () => {
    const cap = shipRewindOf(REWIND_250).capTicks;
    expect(cap).toBe(15);
    for (const fire of FIRES) {
      const atCap = run({ fire, weapon: 'shot', compensation: null, shift: cap }).hitAt;
      expect(run({ fire, weapon: 'shot', compensation: REWIND_250, view: { lag: 30 } }).hitAt, `lag 30, fire ${fire}`).toBe(atCap);
      // A client claiming it is looking at the first tick of the round gets the cap and no more.
      expect(run({ fire, weapon: 'shot', compensation: REWIND_250, view: { tick: 0 } }).hitAt, `forged, fire ${fire}`).toBe(atCap);
    }
  });

  it('a ship that respawned is judged where it is now, never where its last life was', () => {
    // The target sits in the line of fire until tick 50, then is somewhere else. The shot fired at 30 arrives about 26 ticks
    // later, and with a 15-tick view lag is judged against where the target was before it moved.
    const trial = { fire: 30, weapon: 'shot' as const, compensation: REWIND_250, view: { lag: 15 }, still: true };
    expect(run({ ...trial, moveAt: { tick: 50, how: 'teleport' } }).hitAt).not.toBeNull();
    expect(run({ ...trial, moveAt: { tick: 50, how: 'respawn' } }).hitAt).toBeNull();
    // And with no compensation, neither is hit.
    expect(run({ ...trial, compensation: null, moveAt: { tick: 50, how: 'teleport' } }).hitAt).toBeNull();
  });

  it('is on by default in versus, at the measured cap, and can be turned off', () => {
    const on = playing(2, 'versus');
    on.server.tick();
    expect(on.sim.lagCompensation).toEqual(shipRewindOf(DEFAULT_LAG_COMPENSATION));
    expect(compensationName(DEFAULT_LAG_COMPENSATION)).toBe('rewind:250');
    const off = playing(2, 'versus', makeServer({ lagCompensation: null }));
    off.server.tick();
    expect(off.sim.lagCompensation).toBeNull();
  });

  it('only in versus: co-op rooms judge everything where it is', () => {
    const l = playing(2, 'coop', makeServer({ lagCompensation: REWIND_250 }));
    l.server.tick();
    expect(l.sim.lagCompensation).toBeNull();
    const v = playing(2, 'versus', makeServer({ lagCompensation: REWIND_250 }));
    v.server.tick();
    expect(v.sim.lagCompensation).toEqual(shipRewindOf(REWIND_250));
  });
});

describe('lag compensation settings', () => {
  it('parses every variant, and names it back the same way', () => {
    for (const name of ['rewind:250', 'laser:150', 'fade:250:400']) expect(compensationName(parseCompensation(name))).toBe(name);
    expect(COMPENSATION_NAMES).toEqual(['none', 'rewind', 'laser', 'fade']);
    expect(parseCompensation('none')).toBeNull();
    expect(parseCompensation('rewind:200')).toEqual({ capMs: 200, shots: 'flight', fadeMs: 0, lasers: true });
    expect(parseCompensation('laser:200')).toMatchObject({ shots: 'off', lasers: true });
    expect(parseCompensation('fade:250:400')).toMatchObject({ capMs: 250, shots: 'fade', fadeMs: 400 });
  });

  it('refuses nonsense and caps outside 1-1000 ms', () => {
    for (const bad of ['', 'rewind', 'rewind:0', 'rewind:5000', 'rewind:-1', 'fade:250', 'sideways:100', 'rewind:abc']) {
      expect(() => parseCompensation(bad), bad).toThrow();
    }
  });

  it('the view tick on an input batch is validated like the rest of the message', () => {
    const ok = parseClientMessage(JSON.stringify({ t: 'in', s: 0, c: [[0, 0, 0]], v: 123.4 }));
    expect(ok.ok && ok.value.t === 'in' && ok.value.v).toBe(123.4);
    for (const v of [-1, 'x', null, 1e12]) {
      expect(parseClientMessage(JSON.stringify({ t: 'in', s: 0, c: [[0, 0, 0]], v })).ok, String(v)).toBe(false);
    }
  });
});
