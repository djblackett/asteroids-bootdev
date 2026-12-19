/**
 * Fairness of the `catchup` input policy (docs/multiplayer-prediction.md, "Fairness and timing"): whatever a client does with the
 * timing of its commands, short of not sending them, it must not move further, shoot more often, fire lasers more often, boost
 * more often or hold a power-up longer than the same commands sent on time. Delivery is driven by schedules, ordinary (a hiccup)
 * and adversarial (a periodic lag switch, bursts, floods, seeded random).
 *
 * Which clock a timer follows is part of the contract: movement follows the commands a player sent (a ship moves only when a
 * command says so), everything timed (cooldowns, boost, power-ups, respawn protection) follows the world's clock.
 */
import { describe, expect, it } from 'vitest';
import {
  BOOST_SPEED_MULTIPLIER,
  LASER_BEAM_MAX_SHOTS,
  PLAYER_RESPAWN_INVULNERABILITY,
  PLAYER_SPEED,
  RAPID_FIRE_DURATION,
} from '../../src/core/constants';
import { NO_INPUT, activateRapidFire, respawnPlayer, type PlayerInput } from '../../src/core/player';
import { CATCHUP_CUSHION, CATCHUP_MAX_DEBT, encodeInput, inputQueueLimit } from '../../src/net/protocol';
import { makeServer, playing, quiet, shipOf, type FakeClient } from './harness';

const TICK = 1 / 60;
const STEP = PLAYER_SPEED * TICK; // px a ship moves in one tick of a held move key

/** Whether the commands made on tick `t` are sent on that tick (true) or kept back until a later one. */
type Schedule = (t: number) => boolean;

const onTime: Schedule = () => true;
/** A periodic lag switch: the last `hold` ticks of every `every` are kept back and sent together with the next tick's. */
const lagSwitch =
  (hold: number, every: number): Schedule =>
  (t) =>
    t % every < every - hold;
/** A seeded run of random holds, each 1 to 60 ticks. */
function randomHolds(seed: number): Schedule {
  let s = seed >>> 0 || 1;
  const next = (): number => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const sends: boolean[] = [];
  return (t) => {
    while (sends.length <= t) {
      const hold = next() < 0.5 ? 0 : 1 + Math.floor(next() * 60);
      for (let i = 0; i < hold; i++) sends.push(false);
      sends.push(true);
    }
    return sends[t] as boolean;
  };
}

interface Tally {
  shots: number;
  lasers: number;
  boosts: number;
  pathLength: number;
  perTickMax: number;
  /** Largest path flown by any prefix of the run in excess of what that many ticks of held move keys allow. */
  worstOvershoot: number;
  maxDebt: number;
  maxQueue: number;
  queueLimitBroken: boolean;
  /** Commands the server played (applied, not discarded). */
  played: number;
}

function runRound(options: {
  policy?: 'catchup' | 'trim';
  ticks: number;
  intent: (t: number) => PlayerInput;
  schedule: Schedule;
  /** Ticks to run after the player stops. */
  settle?: number;
  setup?: (ship: ReturnType<typeof shipOf>) => void;
  /** Called after every server tick. */
  each?: (t: number, ship: ReturnType<typeof shipOf>) => void;
}): Tally {
  const l = playing(1, 'coop', makeServer({ inputPolicy: options.policy ?? 'catchup' }));
  quiet(l.sim);
  const c = l.clients[0] as FakeClient;
  const member = l.room.members.find((m) => m.id === c.id)!;
  options.setup?.(shipOf(l, c));
  const seen = new Set<unknown>();
  const tally: Tally = {
    shots: 0,
    lasers: 0,
    boosts: 0,
    pathLength: 0,
    perTickMax: 0,
    worstOvershoot: 0,
    maxDebt: 0,
    maxQueue: 0,
    queueLimitBroken: false,
    played: 0,
  };
  let kept: Array<ReturnType<typeof encodeInput>> = [];
  let keptFrom = 0;
  let seq = 0;
  let last = { ...shipOf(l, c).position };
  let cooldown = 0;
  const total = options.ticks + (options.settle ?? 0);
  for (let t = 0; t < total; t++) {
    if (t < options.ticks) {
      if (kept.length === 0) keptFrom = seq;
      kept.push(encodeInput(options.intent(t)));
      seq++;
      if (options.schedule(t)) {
        // A message carries at most 8 commands; a burst after a stall is several messages, sent back to back.
        for (let i = 0; i < kept.length; i += 8) c.send({ t: 'in', s: keptFrom + i, c: kept.slice(i, i + 8) });
        kept = [];
      }
    }
    // A queue deeper than the policy allows must be trimmed the moment it is filled, before the next tick runs.
    tally.maxQueue = Math.max(tally.maxQueue, member.queue.length);
    if (member.queue.length > inputQueueLimit(l.room.inputPolicy, member.debt)) tally.queueLimitBroken = true;
    const ackBefore = member.ack;
    const queuedBefore = member.queue.length;
    l.server.tick();
    // Commands taken from the queue this tick (a trim would show as a jump in ack with no queue to take it from).
    tally.played += Math.min(member.ack - ackBefore, queuedBefore);
    for (const s of l.sim.shots) if (!seen.has(s)) (seen.add(s), tally.shots++);
    for (const b of l.sim.lasers) if (!seen.has(b)) (seen.add(b), tally.lasers++);
    const now = shipOf(l, c);
    if (now.boost.cooldown > cooldown + 1e-9) tally.boosts++;
    cooldown = now.boost.cooldown;
    const step = Math.hypot(now.position.x - last.x, now.position.y - last.y);
    tally.pathLength += step;
    tally.perTickMax = Math.max(tally.perTickMax, step);
    tally.worstOvershoot = Math.max(tally.worstOvershoot, tally.pathLength - STEP * (t + 1));
    tally.maxDebt = Math.max(tally.maxDebt, member.debt);
    last = { ...now.position };
    options.each?.(t, now);
  }
  return tally;
}

const hold = (patch: Partial<PlayerInput>) => (): PlayerInput => ({ ...NO_INPUT, ...patch });
/** A fresh press every other tick: the key has to be released to press again. */
const tap = (key: 'laser' | 'boost') => (t: number): PlayerInput => ({ ...NO_INPUT, [key]: t % 2 === 0 });

const SWITCHES: Array<[string, Schedule]> = [
  ['hold 24 of 48', lagSwitch(24, 48)],
  ['hold 24 of 72', lagSwitch(24, 72)],
  ['hold 12 of 24', lagSwitch(12, 24)],
  ['hold 20 of 40', lagSwitch(20, 40)],
  ['hold 6 of 12', lagSwitch(6, 12)],
  ['random holds, seed 1', randomHolds(1)],
  ['random holds, seed 2', randomHolds(2)],
];

describe('catchup fairness: movement', () => {
  it('on-time commands fly exactly the path they are', () => {
    const t = runRound({ ticks: 120, intent: hold({ move: 1 }), schedule: onTime });
    expect(t.perTickMax).toBeLessThanOrEqual(STEP + 1e-6);
    expect(t.pathLength).toBeLessThanOrEqual(120 * STEP + 1e-6);
  });

  for (const [name, schedule] of SWITCHES) {
    it(`no schedule lets a ship fly further than its commands: ${name}`, () => {
      const t = runRound({ ticks: 900, intent: hold({ move: 1, rotate: 1 }), schedule, settle: 60 });
      // After any number of ticks, at most that many commands have been played.
      expect(t.worstOvershoot).toBeLessThanOrEqual(1e-6);
      // And no tick moves a ship more than two commands' worth, so no more than a ship's own width.
      expect(t.perTickMax).toBeLessThanOrEqual(2 * STEP + 1e-6);
    });
  }

  it('the queue and the debt stay inside their limits whatever the schedule', () => {
    for (const [, schedule] of SWITCHES) {
      const t = runRound({ ticks: 600, intent: hold({ move: 1 }), schedule });
      expect(t.maxDebt).toBeLessThanOrEqual(CATCHUP_MAX_DEBT);
      expect(t.queueLimitBroken).toBe(false);
    }
  });

  it('a flood of commands, far faster than real time, is played at the rate of real time', () => {
    const l = playing(1, 'coop', makeServer({ inputPolicy: 'catchup' }));
    quiet(l.sim);
    const c = l.clients[0] as FakeClient;
    const start = { ...shipOf(l, c).position };
    const go = encodeInput({ ...NO_INPUT, move: 1 });
    let seq = 0;
    for (let t = 0; t < 300; t++) {
      // One full message a tick: eight times real time. (More than that is refused by the rate limit, not by the queue.)
      c.send({ t: 'in', s: seq, c: Array.from({ length: 8 }, () => go) });
      seq += 8;
      l.server.tick();
      const p = shipOf(l, c).position;
      expect(Math.hypot(p.x - start.x, p.y - start.y)).toBeLessThanOrEqual((t + 1) * STEP + 1e-6);
    }
  });

  it('a ship that is out of the round earns no debt to spend when it returns', () => {
    const l = playing(1, 'coop', makeServer({ inputPolicy: 'catchup' }));
    quiet(l.sim);
    const c = l.clients[0] as FakeClient;
    const member = l.room.members.find((m) => m.id === c.id)!;
    const ship = shipOf(l, c);
    ship.lives = 0;
    for (let t = 0; t < 120; t++) l.server.tick();
    expect(member.debt).toBe(0);
  });
});

describe('catchup fairness: what is timed follows the world clock', () => {
  // On-time delivery is the reference. Allow one action for where in a cooldown the window starts and ends.
  it('shots: no schedule shoots more often than on-time delivery', () => {
    const honest = runRound({ ticks: 900, intent: hold({ shoot: true }), schedule: onTime, settle: 60 });
    for (const [name, schedule] of SWITCHES) {
      const t = runRound({ ticks: 900, intent: hold({ shoot: true }), schedule, settle: 60 });
      expect(t.shots, name).toBeLessThanOrEqual(honest.shots + 1);
    }
  });

  it('shots with Rapid Fire: no schedule shoots more often than on-time delivery', () => {
    const setup = (ship: ReturnType<typeof shipOf>): void => activateRapidFire(ship);
    const honest = runRound({ ticks: 240, intent: hold({ shoot: true }), schedule: onTime, settle: 60, setup });
    for (const [name, schedule] of SWITCHES) {
      const t = runRound({ ticks: 240, intent: hold({ shoot: true }), schedule, settle: 60, setup });
      expect(t.shots, name).toBeLessThanOrEqual(honest.shots + 1);
    }
  });

  it('lasers: no schedule fires them more often than on-time delivery', () => {
    const honest = runRound({ ticks: 360, intent: tap('laser'), schedule: onTime, settle: 60 });
    for (const [name, schedule] of SWITCHES) {
      const t = runRound({ ticks: 360, intent: tap('laser'), schedule, settle: 60 });
      expect(t.lasers, name).toBeLessThanOrEqual(honest.lasers + 1);
    }
  });

  it('laser charges are a budget no schedule can enlarge', () => {
    for (const [name, schedule] of [['on time', onTime], ...SWITCHES] as Array<[string, Schedule]>) {
      const t = runRound({ ticks: 1800, intent: tap('laser'), schedule, settle: 120 });
      expect(t.lasers, name).toBeLessThanOrEqual(LASER_BEAM_MAX_SHOTS);
    }
  }, 60_000);

  it('boost: no schedule flies further than on-time delivery, however its commands are held back', () => {
    // Circling keeps the ship off the walls, so path length is a count of steps. Boost is a window of world time and, since
    // 2026-12-19, also a budget of the ship's own commands (`boost.travel`): a ship that held CATCHUP_MAX_DEBT of them back and plays
    // them two a tick inside the window flies no more of them boosted than the boost's duration. Before, it flew up to
    // CATCHUP_MAX_DEBT more (docs/multiplayer-combat.md measured +157 px a boost for a lag switch timed to the press).
    // The run ends between boosts (five start at 0, 8, 16, 24 and 32 s; the last ends at 35 s), so that no boost is cut short by
    // the end of the commands: a ship running a few commands behind would otherwise have more of them left inside its last window.
    const intent = (t: number): PlayerInput => ({ ...NO_INPUT, move: 1, rotate: 1, boost: t % 2 === 0 });
    const honest = runRound({ ticks: 2200, intent, schedule: onTime, settle: 60 });
    expect(honest.boosts).toBe(5);
    for (const [name, schedule] of SWITCHES) {
      const t = runRound({ ticks: 2200, intent, schedule, settle: 60 });
      expect(t.pathLength - honest.pathLength, name).toBeLessThanOrEqual(1e-6);
    }
  }, 60_000);

  it('boost: a lag switch timed to the press gains nothing (the demonstrated exploit)', () => {
    // Press boost, hold that command and the 23 after it, then send them together: the boost starts late, and the held commands
    // are played two a tick inside its window. Every boost of the run is pressed the same way.
    const every = 8 * 60 + 6;
    const intent = (t: number): PlayerInput => ({ ...NO_INPUT, move: 1, rotate: 0.5, boost: t >= 60 && (t - 60) % every === 0 });
    const pressHold = (hold: number): Schedule => (t) => !(t >= 60 && (t - 60) % every < hold);
    const boostedSteps = (t: Tally): number => (t.pathLength - t.played * STEP) / ((BOOST_SPEED_MULTIPLIER - 1) * STEP);
    const honest = runRound({ ticks: 3 * every, intent, schedule: onTime, settle: 60 });
    expect(honest.boosts).toBe(3);
    for (const hold of [6, 12, 18, CATCHUP_MAX_DEBT]) {
      const t = runRound({ ticks: 3 * every, intent, schedule: pressHold(hold), settle: 60 });
      expect(t.boosts, `hold ${hold}`).toBe(3);
      expect(t.played, `hold ${hold}`).toBe(honest.played);
      // The same commands, boosted no more often: every boost covers its duration in commands, not more.
      expect(boostedSteps(t), `hold ${hold}`).toBeLessThanOrEqual(boostedSteps(honest) + 1e-6);
    }
  });

  it('boost: a tick spent waiting for a late command costs the boost none of its commands', () => {
    // A 20-tick hiccup in the middle of a boost: the ship waits, then catches up inside the window. A waiting tick spends world
    // time, not `travel`, so it loses none of the boost's commands to the wait. What it can lose is the commands still queued when the
    // window ends: catch-up leaves CATCHUP_CUSHION of them waiting, so up to that many are flown after the boost instead of in it.
    // Had waiting ticks counted against `travel`, it would lose all 20.
    const intent = (t: number): PlayerInput => ({ ...NO_INPUT, move: 1, rotate: 0.5, boost: t === 10 });
    const hiccup: Schedule = (t) => !(t >= 60 && t < 80);
    const honest = runRound({ ticks: 300, intent, schedule: onTime, settle: 60 });
    const late = runRound({ ticks: 300, intent, schedule: hiccup, settle: 60 });
    const extra = (BOOST_SPEED_MULTIPLIER - 1) * STEP;
    expect(late.played).toBe(honest.played);
    expect(late.pathLength).toBeLessThanOrEqual(honest.pathLength + 1e-6);
    expect(honest.pathLength - late.pathLength).toBeLessThanOrEqual((CATCHUP_CUSHION + 1) * extra + 1e-6);
  });

  it('boost: no schedule starts boosts more often than on-time delivery', () => {
    const honest = runRound({ ticks: 2000, intent: tap('boost'), schedule: onTime, settle: 60 });
    for (const [name, schedule] of SWITCHES) {
      const t = runRound({ ticks: 2000, intent: tap('boost'), schedule, settle: 60 });
      expect(t.boosts, name).toBeLessThanOrEqual(honest.boosts);
    }
  }, 60_000);

  it('a power-up and respawn protection last as long in world time whatever the schedule', () => {
    for (const [name, schedule] of [['on time', onTime], ...SWITCHES] as Array<[string, Schedule]>) {
      const seen: Array<{ rapid: number; respawn: number }> = [];
      runRound({
        ticks: 90,
        intent: hold({ move: 1 }),
        schedule,
        setup: (ship) => {
          respawnPlayer(ship, ship.position.x, ship.position.y);
          activateRapidFire(ship);
        },
        each: (t, ship) => {
          if (t === 89) seen.push({ rapid: ship.rapidFire.timer, respawn: ship.respawnTimer });
        },
      });
      const worldTime = 90 * TICK;
      expect(seen[0]?.rapid, name).toBeCloseTo(RAPID_FIRE_DURATION - worldTime, 6);
      expect(seen[0]?.respawn, name).toBeCloseTo(PLAYER_RESPAWN_INVULNERABILITY - worldTime, 6);
    }
  });
});
