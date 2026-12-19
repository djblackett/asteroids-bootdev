/**
 * The offline network laboratory: the real server (`GameServer`, `Room`, `GameSim`) and four real clients (`OnlineGame`,
 * `Predictor`), flown by the lab's autopilot, joined by scripted links on one simulated clock. Nothing waits for real time, so a
 * minute of play runs in a few seconds, and the same scenario, seed and strategy always give the same numbers. That is what
 * lets prediction strategies be compared on identical conditions; the live lab (real browsers, real sockets) then confirms the
 * result. See docs/multiplayer-prediction.md.
 *
 * What it does not model: TCP itself (a stall holds messages and releases them together, as the lab's stream stalls do), packet
 * loss, rendering cost, and the connection layer's reconnects (keep stalls under its 8 s silence limit).
 */
import { BOOST_SPEED_MULTIPLIER, PLAYER_LIVES, PLAYER_SPEED } from '../../src/core/constants';
import type { PlayerInput, PlayerState } from '../../src/core/player';
import { seededRng } from '../../src/core/rng';
import type { NetConnection } from '../../src/net/client/connection';
import { OnlineGame, type OnlineFrame } from '../../src/net/client/onlineGame';
import type { PredictionStrategyName } from '../../src/net/client/prediction';
import { DEFAULT_INPUT_POLICY, PROTOCOL_VERSION, type ClientMessage, type InputPolicy, type RoomMode, type ServerMessage } from '../../src/net/protocol';
import { GameServer, type Session } from '../../src/net/server/gameServer';
import type { Member, Room } from '../../src/net/server/room';
import { FIXED_DT } from '../../src/replay/constants';
import { JumpDetector, stats } from '../shared/measure';
import { botViewOf, createBot, type BotView } from '../web/bot';
import { TruthRecorder, type RemoteTrace } from './remote';

export type Direction = 'up' | 'down';

/** One direction of a link. Latency is one way; jitter is uniform ±, and never reorders (as TCP). */
export interface LinkSpec {
  latencyMs: number;
  jitterMs: number;
}

export interface Interruption {
  /** Seconds into the measured part of the run. */
  at: number;
  seconds: number;
  dirs: Direction[];
  /** All four players instead of only the watched one (player 1). */
  everyone?: boolean;
  /** These players (0 is player 1) instead of only the watched one. */
  players?: number[];
}

export interface SimScenario {
  name: string;
  title: string;
  /** Measured seconds (after `warmupSeconds` of unmeasured play). */
  seconds: number;
  warmupSeconds?: number;
  mode?: RoomMode;
  /** Every link, both directions, unless `up` / `down` override it for player 1. */
  link: LinkSpec;
  up?: LinkSpec;
  down?: LinkSpec;
  /** Player 1's `down` link starts this many measured seconds in (before then: `link`), as when a live step changes conditions. */
  downFrom?: number;
  interruptions?: Interruption[];
}

export interface SimOptions {
  strategy: PredictionStrategyName;
  seed: number;
  /** The server's handling of late commands (default: the server's default). */
  inputPolicy?: InputPolicy;
  /** Frame rate of each client (the lab's browsers render at 56 to 60). */
  fps?: readonly number[];
  /** Strategy for the other three clients (default: the same). */
  othersStrategy?: PredictionStrategyName;
  /** How player 1 interpolates everything else (default: the client's default), and the other three (default: the same). */
  interpolation?: string;
  othersInterpolation?: string;
  /** Record what player 1 received and drew, and where everything really was, for `replayRemote`. */
  trace?: boolean;
  /**
   * What the autopilots steer by. `drawn` (default): their own screen, as a person would. `snapshot`: the newest snapshot as it
   * arrived, so that nothing the interpolation does can reach the commands (the isolation test).
   */
  botSees?: 'drawn' | 'snapshot';
}

/** What player 1 saw over the measured part of a run. */
export interface SimResult {
  scenario: string;
  strategy: PredictionStrategyName;
  inputPolicy: InputPolicy;
  seed: number;
  measuredSeconds: number;
  /** Corrections of the simulated ship larger than 0.5 px, per minute; their p95 and largest size (px). */
  correctionsPerMin: number;
  correctionP95Px: number;
  correctionMaxPx: number;
  /** Corrections drawn at once, not blended: how many, and the largest (px). Respawns and hits are not counted. */
  snaps: number;
  snapMaxPx: number;
  /** Visible jumps of the drawn ship (the lab's definition), per minute, and the largest excess (px). */
  ownJumpsPerMin: number;
  jumpMaxPx: number;
  /** Predicted position after input N against the server's after it applied input N (px). */
  predictionErrorP95Px: number;
  predictionErrorMaxPx: number;
  /**
   * The drawn ship when input N was the newest, against where the server had the ship when it applied or discarded input N (px):
   * how far what the player saw was from what actually happened.
   */
  screenErrorP50Px: number;
  screenErrorP95Px: number;
  screenErrorMaxPx: number;
  /** Share of flying frames with live controls, and the longest stretch without (ms). */
  livePct: number;
  longestHoldMs: number;
  /**
   * Per interruption: from the link's return to the first frame at which the controls are live, the drawn ship is within 2 px of
   * the simulated one, and no correction of 5 px or more happened in the 150 ms before (ms; 5000 if not within 5 s).
   */
  recoveryMs: number[];
  /** Times the server's ship lost a life, and its final score: gameplay, not presentation. */
  hits: number;
  score: number;
  /** With `trace`: player 1's snapshots, frames and the server's truth. */
  trace?: RemoteTrace;
  /** A digest of every command every client sent and of the server's ships at the end: equal digests, equal games. */
  gameDigest: string;
}

const TICK_MS = 1000 / 60;

export class Link {
  private readonly queue: Array<{ at: number; text: string }> = [];
  private head = 0;
  private lastAt = 0;

  constructor(
    private readonly spec: LinkSpec,
    private readonly stalls: Array<[number, number]>,
    private readonly rng: () => number,
    /** Before this time (ms), `before` instead of `spec`. */
    private readonly change?: { at: number; before: LinkSpec },
  ) {}

  send(now: number, text: string): void {
    const spec = this.change && now < this.change.at ? this.change.before : this.spec;
    const jitter = spec.jitterMs > 0 ? (this.rng() * 2 - 1) * spec.jitterMs : 0;
    let at = Math.max(now + Math.max(0, spec.latencyMs + jitter), this.lastAt);
    // A stall holds everything that would arrive during it; it all arrives when the link comes back.
    for (const [start, end] of this.stalls) if (at >= start && at < end) at = end;
    this.lastAt = at;
    this.queue.push({ at, text });
  }

  get nextAt(): number {
    return this.head < this.queue.length ? (this.queue[this.head] as { at: number }).at : Infinity;
  }

  take(now: number): string[] {
    const out: string[] = [];
    while (this.head < this.queue.length && (this.queue[this.head] as { at: number }).at <= now) out.push((this.queue[this.head++] as { text: string }).text);
    if (this.head > 1024) {
      this.queue.splice(0, this.head);
      this.head = 0;
    }
    return out;
  }
}

interface SimClient {
  index: number;
  up: Link;
  down: Link;
  session: Session;
  online: OnlineGame;
  listeners: Set<(m: ServerMessage) => void>;
  fps: number;
  nextFrameAt: number;
  lastFrameAt: number;
  frame: OnlineFrame | null;
  bot: ReturnType<typeof createBot>;
  ticksThisFrame: number;
  sentThisFrame: boolean;
  lastSeq: number;
}

const epochOf = (p: { lives: number; isRespawning: boolean }): string => `${p.lives}:${p.isRespawning}`;

export function runSim(scenario: SimScenario, options: SimOptions): SimResult {
  const warmupMs = (scenario.warmupSeconds ?? 6) * 1000;
  const endMs = warmupMs + scenario.seconds * 1000;
  const mode = scenario.mode ?? 'coop';
  const fps = options.fps ?? [60, 58, 59, 57];
  let now = 0;
  let digest = 0;
  const inputPolicy = options.inputPolicy ?? DEFAULT_INPUT_POLICY;
  const server = new GameServer({ seed: options.seed, clock: () => now, timing: { countdownTicks: 30, resultsTicks: 60 }, inputPolicy });

  const stallsFor = (player: number, dir: Direction): Array<[number, number]> =>
    (scenario.interruptions ?? [])
      .filter((i) => (i.everyone || (i.players ? i.players.includes(player) : player === 0)) && i.dirs.includes(dir))
      .map((i) => [warmupMs + i.at * 1000, warmupMs + (i.at + i.seconds) * 1000]);

  const clients: SimClient[] = [0, 1, 2, 3].map((index) => {
    const up = new Link(index === 0 ? (scenario.up ?? scenario.link) : scenario.link, stallsFor(index, 'up'), seededRng(options.seed * 31 + index * 2 + 1));
    const change = index === 0 && scenario.down && scenario.downFrom !== undefined ? { at: warmupMs + scenario.downFrom * 1000, before: scenario.link } : undefined;
    const down = new Link(index === 0 ? (scenario.down ?? scenario.link) : scenario.link, stallsFor(index, 'down'), seededRng(options.seed * 31 + index * 2 + 2), change);
    const listeners = new Set<(m: ServerMessage) => void>();
    const session = server.connect({ send: (text) => down.send(now, text), close: () => undefined }, `sim${index}`);
    if (!session) throw new Error('server refused a simulated client');
    const conn = {
      state: 'open',
      rttMs: null,
      closeReason: null,
      on: (fn: (m: ServerMessage) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onState: () => () => undefined,
      send: (m: ClientMessage) => {
        const text = JSON.stringify(m);
        // The commands, not the screen they were made by: `v` (lag compensation) depends on how the client draws, not on the game.
        if (m.t === 'in') digest = hash(digest, `${index}${m.v === undefined ? text : JSON.stringify({ ...m, v: undefined })}`);
        up.send(now, text);
        return true;
      },
    };
    const interpolation = index === 0 ? options.interpolation : (options.othersInterpolation ?? options.interpolation);
    const online = new OnlineGame(conn as unknown as NetConnection, {
      now: () => now,
      prediction: index === 0 ? options.strategy : (options.othersStrategy ?? options.strategy),
      ...(interpolation ? { interpolation } : {}),
    });
    const client: SimClient = {
      index,
      up,
      down,
      session,
      online,
      listeners,
      fps: fps[index % fps.length] as number,
      nextFrameAt: 5 + index * 3.7,
      lastFrameAt: 0,
      frame: null,
      bot: createBot(options.seed * 7919 + index + 1),
      ticksThisFrame: 0,
      sentThisFrame: false,
      lastSeq: -1,
    };
    const predictor = online.predictor;
    const apply = predictor.applyLocal.bind(predictor);
    predictor.applyLocal = (seq, input) => {
      client.ticksThisFrame++;
      const result = apply(seq, input);
      if (seq === null) return result;
      client.lastSeq = seq;
      client.sentThisFrame = true;
      if (index === 0 && now >= warmupMs && predictor.state) predictedBySeq.set(seq, { x: predictor.state.position.x, y: predictor.state.position.y, epoch: epochOf(predictor.state) });
      return result;
    };
    conn.send({ t: 'hello', v: PROTOCOL_VERSION, name: `Sim${index + 1}` });
    return client;
  });
  const target = clients[0] as SimClient;
  const truth = options.trace ? new TruthRecorder(warmupMs, endMs) : null;
  if (truth) target.online.interpolator.record = true;

  // --- what is measured ----------------------------------------------------------------------------------------------------------
  const predictedBySeq = new Map<number, { x: number; y: number; epoch: string }>();
  const drawnBySeq = new Map<number, { x: number; y: number; epoch: string }>();
  const serverBySeq = new Map<number, { x: number; y: number; epoch: string; applied: boolean }>();
  const corrections: Array<{ t: number; px: number; shown: number }> = [];
  const timeline: Array<{ t: number; live: boolean; offset: number }> = [];
  const jumps: number[] = [];
  const detector = new JumpDetector();
  let boostSeenAt = -Infinity;
  let flyingFrames = 0;
  let liveFrames = 0;
  let drawnMs = 0;
  let longestHold = 0;
  let holdStart: number | null = null;
  let hits = 0;
  let lastLives: number | null = null;

  {
    const predictor = target.online.predictor;
    const reconcile = predictor.reconcile.bind(predictor);
    predictor.reconcile = (state, ack, idle, nowMs) => {
      reconcile(state, ack, idle, nowMs);
      const c = predictor.lastCorrection;
      if (c && !c.event && c.px > 0.5 && now >= warmupMs) corrections.push({ t: now, px: c.px, shown: c.shownPx });
    };
  }

  let room: Room | null = null;
  let targetMember: Member | null = null;
  let lastAck = -1;
  const shipOf = (): PlayerState | null => (room?.sim && targetMember?.ship != null ? (room.sim.playerByNumber(targetMember.ship) ?? null) : null);
  /** Inputs the server took or threw away since last looked, and where the ship was then. */
  const observeAck = (applied: boolean): void => {
    if (!targetMember) return;
    const ack = targetMember.ack;
    if (ack === lastAck) return;
    const ship = shipOf();
    if (ship && now >= warmupMs && ack > lastAck) {
      // Discarded: the ship stays where it is. Applied: only the last one's result is seen (a catch-up tick applies two).
      for (let seq = applied ? ack : lastAck + 1; seq <= ack; seq++) {
        serverBySeq.set(seq, { x: ship.position.x, y: ship.position.y, epoch: epochOf(ship), applied });
      }
    }
    lastAck = ack;
  };

  // --- the run ---------------------------------------------------------------------------------------------------------------------
  let nextTick = TICK_MS;
  let started = false;
  while (now < endMs) {
    let at = nextTick;
    for (const c of clients) at = Math.min(at, c.nextFrameAt, c.up.nextAt, c.down.nextAt);
    now = at;

    for (const c of clients) {
      for (const text of c.down.take(now)) {
        const m = JSON.parse(text) as ServerMessage;
        if (truth && c === target && m.t === 'snap') truth.arrival(now, text);
        for (const fn of [...c.listeners]) fn(m);
      }
      for (const text of c.up.take(now)) {
        c.session.receive(text);
        if (c === target) observeAck(false);
      }
    }

    if (now >= nextTick) {
      nextTick += TICK_MS;
      server.tick();
      room = room ?? [...server.rooms.values()][0] ?? null;
      if (room && !targetMember) targetMember = room.members.find((m) => m.id === target.session.id) ?? null;
      observeAck(true);
      if (truth && room?.sim && (room.phase === 'playing' || room.phase === 'results')) truth.tick(now, room);
      const sim = room?.sim;
      if (sim && room?.phase === 'playing') {
        const ship = shipOf();
        if (ship) {
          if (lastLives !== null && ship.lives < lastLives && now >= warmupMs) hits++;
          lastLives = ship.lives;
        }
        // As in the lab: nobody is ever eliminated, so all four keep flying.
        for (const p of sim.players) if (p.lives === 1) p.lives = PLAYER_LIVES;
        if (ship) lastLives = ship.lives;
      }
    }

    for (const c of clients) {
      if (c.nextFrameAt > now) continue;
      c.nextFrameAt += 1000 / c.fps;
      const dt = (now - (c.lastFrameAt || now)) / 1000;
      c.lastFrameAt = now;
      c.ticksThisFrame = 0;
      c.sentThisFrame = false;
      const hostile = c.online.room?.mode === 'versus';
      c.online.update(dt, (): PlayerInput => {
        const view = options.botSees === 'snapshot' ? snapshotView(c, hostile) : botViewOf(c.frame, hostile);
        return view ? c.bot(view, FIXED_DT) : { rotate: 0, move: 0, shoot: false, laser: false, boost: false };
      });
      c.frame = c.online.room && (c.online.room.phase === 'playing' || c.online.room.phase === 'results') ? c.online.frame() : null;
      if (c === target && truth) truth.frame(now, c.online, c.frame !== null);
      lobbyStep(c);
      if (c === target) measure(dt);
    }
  }

  function lobbyStep(c: SimClient): void {
    const online = c.online;
    if (!online.room) {
      if (c.index === 0) {
        if (!started) {
          started = true;
          online.create(mode, false);
        }
      } else {
        const code = clients[0]?.online.room?.code;
        if (code && !(c as { joined?: boolean }).joined) {
          (c as { joined?: boolean }).joined = true;
          online.join(code);
        }
      }
    } else if (online.isHost && online.room.phase === 'lobby' && online.room.members.length >= clients.length && !(c as { begun?: boolean }).begun) {
      (c as { begun?: boolean }).begun = true;
      online.start();
    }
  }

  function measure(dt: number): void {
    const frame = target.frame;
    const online = target.online;
    const me = frame?.me;
    if (!frame || !me || !online.driving || now < warmupMs) {
      detector.reset();
      return;
    }
    const predictor = online.predictor;
    const live = predictor.mode === 'live';
    flyingFrames++;
    drawnMs += dt * 1000;
    if (live) {
      liveFrames++;
      if (holdStart !== null) longestHold = Math.max(longestHold, now - holdStart);
      holdStart = null;
    } else if (holdStart === null) holdStart = now;
    timeline.push({ t: now, live, offset: Math.hypot(predictor.errorX, predictor.errorY) });
    if (me.boost.active) boostSeenAt = now;
    const boosted = now - boostSeenAt < 500;
    for (const j of detector.update(
      [{ key: 'own', x: me.position.x, y: me.position.y, maxSpeed: PLAYER_SPEED * (boosted ? BOOST_SPEED_MULTIPLIER : 1), epoch: epochOf(me), seconds: target.ticksThisFrame * FIXED_DT }],
      dt,
    )) {
      jumps.push(j.excess);
    }
    if (target.sentThisFrame) drawnBySeq.set(target.lastSeq, { x: me.position.x, y: me.position.y, epoch: epochOf(me) });
  }

  // --- the figures ---------------------------------------------------------------------------------------------------------------
  if (holdStart !== null) longestHold = Math.max(longestHold, now - holdStart);
  const predictionErrors: number[] = [];
  const screenErrors: number[] = [];
  for (const [seq, truth] of serverBySeq) {
    const predicted = predictedBySeq.get(seq);
    if (truth.applied && predicted && predicted.epoch === truth.epoch) predictionErrors.push(Math.hypot(predicted.x - truth.x, predicted.y - truth.y));
    const drawn = drawnBySeq.get(seq);
    if (drawn && drawn.epoch === truth.epoch) screenErrors.push(Math.hypot(drawn.x - truth.x, drawn.y - truth.y));
  }
  const recoveryMs = (scenario.interruptions ?? []).map((i) => {
    const back = warmupMs + (i.at + i.seconds) * 1000;
    const settled = timeline.find(
      (f) => f.t >= back && f.t <= back + 5000 && f.live && f.offset < 2 && !corrections.some((c) => c.px >= 5 && c.t <= f.t && c.t > f.t - 150),
    );
    return settled ? Math.round(settled.t - back) : 5000;
  });
  const minutes = drawnMs / 60000;
  const correctionStats = stats(corrections.map((c) => c.px));
  const shown = corrections.filter((c) => c.shown > 0);
  const pred = stats(predictionErrors);
  const screen = stats(screenErrors);
  const r = (v: number | undefined, places = 1): number => Math.round((v ?? 0) * 10 ** places) / 10 ** places;
  return {
    scenario: scenario.name,
    strategy: options.strategy,
    inputPolicy,
    seed: options.seed,
    measuredSeconds: r(drawnMs / 1000),
    correctionsPerMin: r(minutes > 0 ? corrections.length / minutes : 0),
    correctionP95Px: r(correctionStats?.p95),
    correctionMaxPx: r(correctionStats?.max),
    snaps: shown.length,
    snapMaxPx: r(Math.max(0, ...shown.map((c) => c.shown))),
    ownJumpsPerMin: r(minutes > 0 ? jumps.length / minutes : 0),
    jumpMaxPx: r(Math.max(0, ...jumps)),
    predictionErrorP95Px: r(pred?.p95),
    predictionErrorMaxPx: r(pred?.max),
    screenErrorP50Px: r(screen?.p50),
    screenErrorP95Px: r(screen?.p95),
    screenErrorMaxPx: r(screen?.max),
    livePct: r(flyingFrames ? (100 * liveFrames) / flyingFrames : 0),
    longestHoldMs: Math.round(longestHold),
    recoveryMs,
    hits,
    score: shipOf()?.score ?? 0,
    ...(truth ? { trace: truth.finish(scenario, options.seed) } : {}),
    gameDigest: `${digest.toString(16)}:${(room?.sim?.players ?? []).map((p) => `${p.playerNumber}@${p.position.x.toFixed(3)},${p.position.y.toFixed(3)}/${p.lives}/${p.score}`).join(';')}`,
  };
}

/** FNV-1a over a string, continued from `h`. */
function hash(h: number, text: string): number {
  let x = h ^ 0x811c9dc5;
  for (let i = 0; i < text.length; i++) x = Math.imul(x ^ text.charCodeAt(i), 0x01000193);
  return x >>> 0;
}

/** The autopilot's view from the newest snapshot as it arrived, not from what was drawn (only the local ship comes from the frame). */
function snapshotView(c: SimClient, hostile: boolean): BotView | null {
  const frame = c.frame;
  const newest = c.online.buffer.newest;
  if (!frame?.me || !newest) return null;
  const view = botViewOf(frame, hostile) as BotView;
  return {
    ...view,
    targets: [
      ...newest.asteroids.filter((a) => !a.dying).map((a) => ({ x: a.x, y: a.y, r: a.radius })),
      ...newest.ufos.map((u) => ({ x: u.x, y: u.y, r: u.type === 'small' ? 15 : 30 })),
    ],
    hazards: newest.ufoShots.map((s) => ({ x: s.x, y: s.y, r: 5 })),
    ships: newest.ships.filter((s) => s.playerNumber !== frame.myShip && s.lives > 0).map((s) => ({ x: s.x, y: s.y, r: 20 })),
  };
}
