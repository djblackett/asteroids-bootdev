/**
 * Late commands and local prediction (docs/multiplayer-prediction.md): what the server does with commands that arrive late under
 * each input policy, what it tells the client about it, and how the client's prediction follows, through stalls in either
 * direction. Smoothing is checked to change only what is drawn.
 */
import { describe, expect, it } from 'vitest';
import { NO_INPUT, type PlayerInput, type PlayerState } from '../../src/core/player';
import { Predictor, type Correction, type PredictionMode, type PredictionStrategyName } from '../../src/net/client/prediction';
import { BOOST_SPEED_MULTIPLIER } from '../../src/core/constants';
import { CATCHUP_MAX_DEBT, INPUT_POLICIES, SERVER_MAX_QUEUED_INPUTS, encodeInput, type InputPolicy, type SnapshotMessage } from '../../src/net/protocol';
import { FakeClient, makeServer, playing, quiet, shipOf, ticks } from './harness';

const TICK_MS = 1000 / 60;

/** Forward, turning one way and then the other: a path on which any lost or extra command shows. */
const weave = (t: number): PlayerInput => ({ ...NO_INPUT, move: 1, rotate: Math.floor(t / 40) % 2 === 0 ? 1 : -1 });

function round(policy: InputPolicy) {
  const l = playing(1, 'coop', makeServer({ inputPolicy: policy }));
  quiet(l.sim);
  const c = l.clients[0] as FakeClient;
  return { ...l, c, ship: () => shipOf(l, c), member: () => l.room.members.find((m) => m.id === c.id)! };
}

describe('the server and late commands', () => {
  it('snapshots say how many ticks the ship has gone without a command, and the room says how late commands are treated', () => {
    for (const policy of INPUT_POLICIES) {
      const l = round(policy);
      l.c.input(weave(0));
      l.server.tick();
      ticks(l.server, 9);
      while (l.room.tickCount % 2 !== 0) l.server.tick();
      const snap = l.c.lastSnap();
      expect(snap.idle).toBe(l.member().starved);
      expect(snap.idle).toBeGreaterThanOrEqual(9);
      expect(l.c.last('room')?.room.inputPolicy).toBe(policy);
    }
  });

  it('catchup: a starved ship waits, then plays every late command, two a tick, and ends exactly where they lead', () => {
    const commands = Array.from({ length: 40 }, (_, t) => weave(t));
    const onTime = round('catchup');
    for (const input of commands) {
      onTime.c.input(input);
      onTime.server.tick();
    }
    const late = round('catchup');
    const start = { ...late.ship().position };
    ticks(late.server, 16);
    // Nothing arrived: the ship has not moved (it waits rather than guessing).
    expect(late.ship().position).toEqual(start);
    expect(late.member().debt).toBe(16);
    // The 16 the server went without arrive together (a late packet), then the rest on time.
    late.c.send({ t: 'in', s: 0, c: commands.slice(0, 8).map(encodeInput) });
    late.c.send({ t: 'in', s: 8, c: commands.slice(8, 16).map(encodeInput) });
    late.c.seq = 16;
    let acked = late.member().ack;
    let mostPerTick = 0;
    for (const input of commands.slice(16)) {
      late.c.input(input);
      late.server.tick();
      mostPerTick = Math.max(mostPerTick, late.member().ack - acked);
      acked = late.member().ack;
    }
    ticks(late.server, 20);
    expect(late.member().ack).toBe(39);
    expect(mostPerTick).toBe(2);
    expect(late.ship().position.x).toBeCloseTo(onTime.ship().position.x, 6);
    expect(late.ship().position.y).toBeCloseTo(onTime.ship().position.y, 6);
    expect(late.ship().rotation).toBeCloseTo(onTime.ship().rotation, 6);
  });

  it('catchup: a ship owes only ticks it waited, so commands sent faster than real time are trimmed, not played faster', () => {
    const l = round('catchup');
    const start = { ...l.ship().position };
    const ahead = { ...NO_INPUT, move: 1 };
    for (let t = 0; t < 120; t++) {
      l.c.send({ t: 'in', s: l.c.seq, c: [encodeInput(ahead), encodeInput(ahead)] });
      l.c.seq += 2;
      l.server.tick();
    }
    // 120 ticks at 300 px/s is 600 px; a wall may stop it sooner, nothing may take it further.
    expect(Math.hypot(l.ship().position.x - start.x, l.ship().position.y - start.y)).toBeLessThanOrEqual(600 + 1e-6);
    expect(l.member().debt).toBe(0);
  });

  it('catchup: debt is capped, and a backlog deeper than it can repay is stale and trimmed', () => {
    const l = round('catchup');
    ticks(l.server, 200);
    expect(l.member().debt).toBe(CATCHUP_MAX_DEBT);
    l.c.send({ t: 'in', s: 0, c: Array.from({ length: 8 }, () => encodeInput(weave(0))) });
    for (let s = 8; s < 64; s += 8) l.c.send({ t: 'in', s, c: Array.from({ length: 8 }, () => encodeInput(weave(0))) });
    expect(l.member().queue.length).toBeLessThanOrEqual(2);
    expect(l.member().debt).toBe(0);
  });

  it('the policy can be changed at run time, and every member hears of it', () => {
    const l = round('trim');
    l.room.setInputPolicy('catchup');
    l.server.tick();
    expect(l.c.last('room')?.room.inputPolicy).toBe('catchup');
  });
});

interface Run {
  predictor: Predictor;
  corrections: Array<{ t: number } & Correction>;
  modes: PredictionMode[];
  sent: Array<PlayerInput | null>;
  /** Distance between the drawn ship and the server's, per tick. */
  drawnError: number[];
  server: () => PlayerState;
}

/**
 * One client and the server, tick by tick, with the link up or held in each direction: held messages arrive together when it
 * comes back, as after a TCP stall.
 */
function drive(options: {
  policy: InputPolicy;
  strategy: PredictionStrategyName;
  ticks: number;
  upHeld?: (t: number) => boolean;
  downHeld?: (t: number) => boolean;
  input?: (t: number) => PlayerInput;
}): Run {
  const l = round(options.policy);
  const predictor = new Predictor();
  predictor.setStrategy(options.strategy);
  predictor.inputPolicy = options.policy;
  ticks(l.server, 2);
  predictor.reconcile(l.c.lastSnap().me, l.c.lastSnap().ack, l.c.lastSnap().idle ?? 0, 0);
  const up: object[] = [];
  const down: SnapshotMessage[] = [];
  let seen = l.c.snaps().length;
  let seq = 0;
  const run: Run = { predictor, corrections: [], modes: [], sent: [], drawnError: [], server: () => l.ship() };
  for (let t = 0; t < options.ticks; t++) {
    const now = (t + 1) * TICK_MS;
    predictor.beginTick(now);
    const input = predictor.outgoing((options.input ?? weave)(t));
    run.sent.push(input);
    if (input) up.push({ t: 'in', s: seq, c: [encodeInput(input)] });
    predictor.applyLocal(input ? seq++ : null, input ?? NO_INPUT);
    if (!options.upHeld?.(t)) for (const m of up.splice(0)) l.c.send(m);
    l.server.tick();
    const snaps = l.c.snaps();
    down.push(...snaps.slice(seen));
    seen = snaps.length;
    if (!options.downHeld?.(t)) {
      for (const snap of down.splice(0)) {
        predictor.reconcile(snap.me, snap.ack, snap.idle ?? 0, now);
        if (predictor.lastCorrection) run.corrections.push({ t, ...predictor.lastCorrection });
      }
    }
    predictor.decay(1 / 60);
    run.modes.push(predictor.mode);
    const drawn = predictor.drawn();
    if (drawn) run.drawnError.push(Math.hypot(drawn.position.x - l.ship().position.x, drawn.position.y - l.ship().position.y));
  }
  return run;
}

const largest = (run: Run, from: number, to: number): number => Math.max(0, ...run.corrections.filter((c) => c.t >= from && c.t < to && !c.event).map((c) => c.px));

describe('local prediction through interruptions', () => {
  const stall = (from: number, to: number) => (t: number) => t >= from && t < to;

  it('nothing interferes: no correction, whatever the strategy or policy', () => {
    for (const policy of INPUT_POLICIES) {
      for (const strategy of ['legacy', 'bounded'] as const) {
        const run = drive({ policy, strategy, ticks: 240 });
        expect(run.predictor.corrections, `${strategy}/${policy}`).toBe(0);
        expect(run.modes.every((m) => m === 'live')).toBe(true);
      }
    }
  });

  it('an upload stall: the client sees the server going without it and shows what the server does; legacy snaps back', () => {
    for (const policy of INPUT_POLICIES) {
      const bounded = drive({ policy, strategy: 'bounded', ticks: 360, upHeld: stall(60, 240) });
      // Starved well before the link returns, and drawn where the server has the ship.
      expect(bounded.modes.slice(150, 240).every((m) => m === 'starved'), policy).toBe(true);
      expect(Math.max(...bounded.drawnError.slice(170, 240)), policy).toBeLessThan(3);
      expect(largest(bounded, 240, 360), policy).toBeLessThan(30);

      const legacy = drive({ policy, strategy: 'legacy', ticks: 360, upHeld: stall(60, 240) });
      expect(Math.max(...legacy.drawnError.slice(170, 240)), policy).toBeGreaterThan(200);
      expect(largest(legacy, 240, 360), policy).toBeGreaterThan(200);
    }
  });

  it('a download stall: the controls are held and nothing is sent; the server waits too, and the return needs no correction', () => {
    const run = drive({ policy: 'catchup', strategy: 'bounded', ticks: 300, downHeld: stall(60, 200) });
    expect(run.modes.slice(100, 200).every((m) => m === 'blind')).toBe(true);
    expect(run.sent.slice(100, 200).every((s) => s === null)).toBe(true);
    expect(run.modes.slice(220).every((m) => m === 'live')).toBe(true);
    expect(largest(run, 200, 300)).toBeLessThan(1);
  });

  it('after a download stall is over, a later upload stall is still recognised as one', () => {
    const run = drive({ policy: 'catchup', strategy: 'bounded', ticks: 480, downHeld: stall(60, 120), upHeld: stall(200, 380) });
    expect(run.modes.slice(140, 200).every((m) => m === 'live')).toBe(true);
    // Recognised from `idle` within about half a second, not only at the 3 s horizon.
    expect(run.modes.slice(260, 380).every((m) => m === 'starved')).toBe(true);
    expect(largest(run, 380, 480)).toBeLessThan(30);
  });

  it('a stall both ways: what was sent before the controls were held is caught up, so the return needs (almost) no correction', () => {
    const bounded = drive({ policy: 'catchup', strategy: 'bounded', ticks: 360, upHeld: stall(60, 240), downHeld: stall(60, 240) });
    expect(largest(bounded, 240, 360)).toBeLessThan(10);
    const legacy = drive({ policy: 'trim', strategy: 'legacy', ticks: 360, upHeld: stall(60, 240), downHeld: stall(60, 240) });
    expect(largest(legacy, 240, 360)).toBeGreaterThan(200);
  });

  it('smoothing changes only what is drawn: the same commands go out and the server ends in the same place', () => {
    const plain = drive({ policy: 'trim', strategy: 'legacy', ticks: 300, upHeld: stall(60, 150) });
    const smoothed = drive({ policy: 'trim', strategy: 'smoothed', ticks: 300, upHeld: stall(60, 150) });
    expect(smoothed.sent).toEqual(plain.sent);
    expect(smoothed.server().position).toEqual(plain.server().position);
    expect(smoothed.predictor.state?.position).toEqual(plain.predictor.state?.position);
    expect(smoothed.drawnError).not.toEqual(plain.drawnError);
  });
});

describe('correction smoothing', () => {
  const ship = (x: number, y: number, extra: Partial<PlayerState> = {}): PlayerState => {
    const l = round('trim');
    return { ...structuredClone(l.ship()), position: { x, y }, velocity: { x: 0, y: 0 }, isRespawning: false, ...extra };
  };

  function corrected(strategy: PredictionStrategyName, from: PlayerState, to: PlayerState) {
    const p = new Predictor();
    p.setStrategy(strategy);
    p.reconcile(from, 0);
    p.reconcile(to, 0);
    return p;
  }

  it('capped: a correction up to 120 px is blended at no more than 480 px/s; a larger one is drawn at once', () => {
    const p = corrected('bounded', ship(400, 300), ship(500, 300));
    expect(p.lastCorrection).toMatchObject({ px: 100, shownPx: 0, event: false });
    let x = p.drawn()!.position.x;
    expect(x).toBeCloseTo(400, 6);
    for (let i = 0; i < 40; i++) {
      p.decay(1 / 60);
      const next = p.drawn()!.position.x;
      expect(next - x).toBeLessThanOrEqual(480 / 60 + 1e-9);
      x = next;
    }
    expect(x).toBeCloseTo(500, 6);
    expect(corrected('bounded', ship(400, 300), ship(560, 300)).lastCorrection).toMatchObject({ shownPx: 160 });
    // Legacy blends exponentially below 60 px and draws anything larger at once.
    expect(corrected('legacy', ship(400, 300), ship(500, 300)).lastCorrection).toMatchObject({ shownPx: 100 });
  });

  it('a respawn or a hit is shown at once and is not counted as a correction', () => {
    const p = corrected('bounded', ship(400, 300), ship(640, 360, { isRespawning: true }));
    expect(p.lastCorrection).toMatchObject({ event: true });
    expect(p.corrections).toBe(0);
    expect(p.drawn()!.position).toEqual({ x: 640, y: 360 });
  });

  it('capped smoothing blends the heading too', () => {
    const p = corrected('bounded', ship(400, 300, { rotation: 10 }), ship(400, 300, { rotation: 50 }));
    expect(p.drawn()!.rotation).toBeCloseTo(10, 6);
    for (let i = 0; i < 30; i++) p.decay(1 / 60);
    expect(p.drawn()!.rotation).toBeCloseTo(50, 6);
  });
});

describe('the largest correction an upload stall can cost', () => {
  // Estimated, from the constants: the server makes up at most SERVER_MAX_QUEUED_INPUTS + CATCHUP_MAX_DEBT commands (plus the one
  // that tips it over), the client has flown every one of them, and concedes the lot in one correction. Network delay adds the
  // commands still in flight when it concedes; `drive` has none. The docs call this the estimated worst case, and the lab's
  // "correction max" the measured maximum: this test keeps the two honest against each other.
  const STEP = 300 / 60;
  const unmadeUp = SERVER_MAX_QUEUED_INPUTS + CATCHUP_MAX_DEBT + 1;
  const worstOnset = (input: (t: number) => PlayerInput, from: number): number => {
    const run = drive({ policy: 'catchup', strategy: 'bounded', ticks: 400, upHeld: (t) => t >= from && t < 300, input });
    return largest(run, 0, 400);
  };

  it('straight flight, no delay: the estimate is reached and not passed', () => {
    const measured = worstOnset(() => ({ ...NO_INPUT, move: 1 }), 10);
    expect(measured).toBeLessThanOrEqual(unmadeUp * STEP + 1e-6);
    expect(measured).toBeGreaterThan((unmadeUp - 3) * STEP);
  });

  it('turning flight costs less than the estimate, and a boosted one more but within boost speed', () => {
    for (const from of [10, 40, 100]) expect(worstOnset(weave, from), `weave from ${from}`).toBeLessThanOrEqual(unmadeUp * STEP + 1e-6);
    const boosted = worstOnset((t) => ({ ...NO_INPUT, move: 1, boost: t < 4 }), 2);
    expect(boosted).toBeGreaterThan(unmadeUp * STEP);
    expect(boosted).toBeLessThanOrEqual(unmadeUp * STEP * BOOST_SPEED_MULTIPLIER + 1e-6);
  });
});

describe('a boost that ends while a hiccup is made up', () => {
  // The ship's timers follow the world's clock, the client's replay counts commands, so while a hiccup is being made up (two
  // commands a tick) the two disagree about when a boost ends: by half the hiccup, in ticks, at most. A boosted step is
  // (BOOST_SPEED_MULTIPLIER - 1) x 5 px longer than an unboosted one. A hiccup elsewhere in a boost costs next to nothing.
  const STEP = 300 / 60;
  const steer = (t: number): PlayerInput => ({ ...NO_INPUT, move: 1, rotate: Math.floor(t / 30) % 2 === 0 ? 1 : -1, boost: t === 5 });
  const worst = (hiccup: number, at: number): number => {
    const run = drive({ policy: 'catchup', strategy: 'bounded', ticks: 400, upHeld: (t) => t >= at && t < at + hiccup, input: steer });
    return largest(run, 0, 400);
  };

  it('costs at most half the hiccup in boosted steps, never a snap', () => {
    const hiccup = 20;
    let most = 0;
    for (let at = 150; at <= 195; at += 3) most = Math.max(most, worst(hiccup, at));
    expect(most).toBeLessThanOrEqual((hiccup / 2) * (BOOST_SPEED_MULTIPLIER - 1) * STEP + 1e-6);
    expect(most).toBeLessThan(120);
  });

  it('costs next to nothing in the middle of a boost', () => {
    for (const at of [20, 60, 120]) expect(worst(20, at), `hiccup at ${at}`).toBeLessThan(5);
  });
});
