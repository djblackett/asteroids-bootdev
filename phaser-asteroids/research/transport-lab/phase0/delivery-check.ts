/**
 * Phase 0: what do today's client and server do when messages are lost or arrive out of order? TCP never lets that happen, so
 * nothing in the game had to care. The real GameServer and one real OnlineGame on one simulated clock (as lab/sim/netsim.ts), a
 * fixed 50 ms each way, and a channel that loses or reorders whole messages. Deterministic; no sockets.
 *
 * It shows what an adapter for an unreliable channel must do itself (drop stale snapshots, repeat inputs), before any is written.
 *
 *   npx vite build --config research/transport-lab/phase0/vite.config.ts && node dist-lab/transport-phase0/delivery-check.js
 */
import type { PlayerInput } from '../../../src/core/player';
import { seededRng } from '../../../src/core/rng';
import type { NetConnection } from '../../../src/net/client/connection';
import { OnlineGame } from '../../../src/net/client/onlineGame';
import { PROTOCOL_VERSION, type ClientMessage, type InputTuple, type ServerMessage } from '../../../src/net/protocol';
import { GameServer } from '../../../src/net/server/gameServer';

interface Case {
  name: string;
  /** Share of snapshots lost, and share delivered 40 ms late (after the next one). */
  snapLoss?: number;
  snapLate?: number;
  /** Share of input messages lost, and how many earlier input messages each one repeats. */
  inputLoss?: number;
  repeat?: number;
  /** The adapter throws away a snapshot older than the newest it has delivered. */
  dropStale?: boolean;
}

const LATENCY = 50;
const SECONDS = 120;

function run(c: Case, seed: number): Record<string, number> {
  let now = 0;
  const server = new GameServer({ seed, clock: () => now, timing: { countdownTicks: 30, resultsTicks: 60 } });
  const lossRng = seededRng(seed * 31 + 5);
  const playRng = seededRng(seed * 17 + 3);
  const queue: Array<{ at: number; run: () => void }> = [];
  const later = (ms: number, run: () => void): void => void queue.push({ at: now + ms, run });
  const listeners = new Set<(m: ServerMessage) => void>();
  let newest = -1;
  const deliver = (text: string): void => {
    const m = JSON.parse(text) as ServerMessage;
    if (m.t === 'snap') {
      if (c.dropStale && m.tick <= newest) return;
      newest = Math.max(newest, m.tick);
    }
    for (const fn of [...listeners]) fn(m);
  };
  const session = server.connect({
    send: (text) => {
      const snap = text.startsWith('{"t":"snap"');
      if (snap && lossRng() < (c.snapLoss ?? 0)) return;
      later(LATENCY + (snap && lossRng() < (c.snapLate ?? 0) ? 40 : 0), () => deliver(text));
    },
    close: () => undefined,
  }, 'phase0');
  if (!session) throw new Error('refused');

  const sent: Array<{ s: number; c: InputTuple[] }> = [];
  const conn = {
    state: 'open',
    rttMs: null,
    closeReason: null,
    snapshotAcks: true,
    on: (fn: (m: ServerMessage) => void) => (listeners.add(fn), () => listeners.delete(fn)),
    onState: () => () => undefined,
    send: (m: ClientMessage) => {
      let out = m;
      if (m.t === 'in') {
        sent.push({ s: m.s, c: m.c });
        const from = sent.slice(-1 - (c.repeat ?? 0)).filter((x) => m.s - x.s < 8);
        // Repeat only an unbroken run of commands that ends in this message's.
        const first = from[0] as { s: number; c: InputTuple[] };
        const all = from.flatMap((x) => x.c);
        if (first.s + all.length === m.s + m.c.length) out = { ...m, s: first.s, c: all };
        if (lossRng() < (c.inputLoss ?? 0)) return true;
      }
      const text = JSON.stringify(out);
      later(LATENCY, () => session.receive(text));
      return true;
    },
  };
  const online = new OnlineGame(conn as unknown as NetConnection, { now: () => now, interpolation: 'hybrid' });
  let corrections = 0;
  let over20 = 0;
  let largest = 0;
  let measuring = false;
  const reconcile = online.predictor.reconcile.bind(online.predictor);
  online.predictor.reconcile = (state, ack, idle, nowMs) => {
    reconcile(state, ack, idle, nowMs);
    const k = online.predictor.lastCorrection;
    if (measuring && k && !k.event && k.px > 0.5) {
      corrections++;
      if (k.px > 20) over20++;
      largest = Math.max(largest, k.px);
    }
  };
  conn.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Ada' });
  let input: PlayerInput = { rotate: 0, move: 0, shoot: false, laser: false, boost: false };
  let presses = 0;
  let started = false;
  let begun: number | null = null;
  let wrong = 0;
  let frames = 0;
  for (let tick = 0; begun === null || now < begun + SECONDS * 1000; tick++) {
    if (tick > 60 * (SECONDS + 60)) throw new Error('the round never started');
    now = (tick * 1000) / 60;
    for (let due = queue.filter((q) => q.at <= now); due.length; due = queue.filter((q) => q.at <= now)) {
      due.sort((a, b) => a.at - b.at);
      for (const d of due) {
        queue.splice(queue.indexOf(d), 1);
        d.run();
      }
    }
    if (tick === 20) online.create('coop', false);
    if (tick === 40 && !started) (started = true), online.start();
    if (playRng() < 1 / 15) input = { rotate: Math.round(playRng() * 2 - 1), move: playRng() < 0.7 ? 1 : -1, shoot: false, laser: false, boost: playRng() < 0.1 };
    if (online.driving && begun === null) begun = now;
    measuring = begun !== null && now > begun + 3000;
    online.update(1 / 60, () => ((presses += input.boost ? 1 : 0), input));
    online.frame();
    server.tick();
    // Lives topped up; the ship keeps flying.
    for (const r of server.rooms.values()) for (const ship of r.sim?.players ?? []) if (ship.lives === 1) ship.lives = 3;
    if (measuring) {
      frames++;
      if ((online.interpolator.info?.beyondTicks ?? 0) > 0) wrong++;
    }
  }
  const minutes = (SECONDS - 3) / 60;
  return { correctionsPerMin: corrections / minutes, over20PerMin: over20 / minutes, largestPx: largest, underrunPct: (100 * wrong) / frames };
}

const cases: Case[] = [
  { name: 'in order, nothing lost' },
  { name: 'snapshots: 5 % lost', snapLoss: 0.05 },
  { name: 'snapshots: 10 % lost', snapLoss: 0.1 },
  { name: 'snapshots: 5 % overtaken, client as it is', snapLate: 0.05 },
  { name: 'snapshots: 5 % overtaken, stale ones dropped', snapLate: 0.05, dropStale: true },
  { name: 'inputs: 2 % lost, not repeated', inputLoss: 0.02 },
  { name: 'inputs: 2 % lost, each message repeats 1 before it', inputLoss: 0.02, repeat: 1 },
  { name: 'inputs: 2 % lost, each message repeats 3 before it', inputLoss: 0.02, repeat: 3 },
  { name: 'inputs: 10 % lost, each message repeats 3 before it', inputLoss: 0.1, repeat: 3 },
];
const seeds = [1, 2, 3, 4, 5];
const results = cases.map((c) => {
  const runs = seeds.map((s) => run(c, s));
  const mean = (k: string): number => Math.round((100 * runs.reduce((a, r) => a + (r[k] as number), 0)) / runs.length) / 100;
  return { case: c.name, correctionsPerMin: mean('correctionsPerMin'), over20PerMin: mean('over20PerMin'), largestPx: Math.round(Math.max(...runs.map((r) => r.largestPx as number)) * 10) / 10, underrunPct: mean('underrunPct') };
});
console.log(JSON.stringify({ seconds: SECONDS, seeds, results }, null, 1));
console.error(results.map((r) => Object.values(r).join(' | ')).join('\n'));
