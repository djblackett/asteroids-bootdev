/** The lab itself: applies commands, runs tours, watches the server and the clients, and tells the pages what is going on. */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { RunningHost } from '../../multiplayer/server';
import { PLAYER_LIVES } from '../../src/core/constants';
import type { GameSim, SimEvent } from '../../src/core/game';
import { DEFAULT_PREDICTION, type PredictionStrategyName } from '../../src/net/client/prediction';
import { DEFAULT_INTERPOLATION, type InterpolationStrategyName } from '../../src/net/client/interpolation';
import { DEFAULT_INPUT_POLICY, type InputPolicy } from '../../src/net/protocol';
import type { Session } from '../../src/net/server/gameServer';
import { compensationName, DEFAULT_LAG_COMPENSATION, parseCompensation } from '../../src/net/server/compensation';
import type { OutboundStats } from '../../src/net/server/outbound';
import type { Member, Room } from '../../src/net/server/room';
import type { SnapshotEncoder } from '../../src/net/snapshotCodec';
import { PLAYERS, describePlayer, summaryText, type PlayerKey } from '../shared/conditions';
import { HELP, parseCommand, type Command, type OverlayKind, type View } from '../shared/commands';
import { stats, type ClientSample } from '../shared/measure';
import { PLAYER_NAMES, type Diagnostics, type LabState, type Notice, type PageRole, type ToPage } from '../shared/messages';
import type { Network } from './network';
import { CLOCK_EVERY_TICKS, LONG_FRAME_MS, Recorder } from './recorder';
import { SeatWatch, type SeatView } from './seats';
import { realClock, type Clock } from './shaper';
import { TourRunner, expandPreset, type Presets, type Tour, type TourStep } from './tours';

/** How much recent history the live diagnostics describe. */
const DIAG_WINDOW_MS = 4000;

export interface LabOptions {
  host: RunningHost;
  network: Network;
  presets: Presets;
  tours: Map<string, Tour>;
  /** Sends to every page of a role (`player` narrows it to one client). */
  send(role: PageRole, message: ToPage, player?: PlayerKey): void;
  log(line: string): void;
  writeReport(recorder: Recorder, name: string): string;
  /** Top ships up before their last life goes, so all four stay in the air. Off: the ordinary rules. */
  keepFlying?: boolean;
  /** `empty`: asteroids, UFOs and pickups are cleared every tick (a duel; docs/multiplayer-combat.md). */
  arena?: 'empty';
  clock?: Clock;
}

interface Recent {
  at: number;
  sample: ClientSample;
}

/** The seat events worth a card on the console page as well as a line in the report. */
const SEAT_NOTICES: Array<[string, string]> = [
  ['server removed', 'Seat removed by the server'],
  ['resumed', 'Resumed the same seat'],
  ['connection lost', 'Server lost the connection (seat kept)'],
  ['DUPLICATE', 'Two seats under one name'],
];

function seatView(m: Member, room: Room | null): SeatView {
  const ship = m.ship !== null ? room?.sim?.playerByNumber(m.ship) : null;
  return { id: m.id, connected: m.connected, ship: m.ship, score: ship?.score ?? 0, lives: ship?.lives ?? 0 };
}

export class Lab {
  view: View = 'split';
  overlays: Record<OverlayKind, boolean> = { predicted: false, authoritative: false, rendered: false, interp: false };
  bots: Record<PlayerKey, boolean> = { p1: true, p2: true, p3: true, p4: true };
  prediction: Record<PlayerKey, PredictionStrategyName> = { p1: DEFAULT_PREDICTION, p2: DEFAULT_PREDICTION, p3: DEFAULT_PREDICTION, p4: DEFAULT_PREDICTION };
  interpolation: Record<PlayerKey, InterpolationStrategyName> = { p1: DEFAULT_INTERPOLATION, p2: DEFAULT_INTERPOLATION, p3: DEFAULT_INTERPOLATION, p4: DEFAULT_INTERPOLATION };
  inputPolicy: InputPolicy;
  compensation = 'none';
  readonly recorder: Recorder;
  private readonly runner: TourRunner;
  private readonly clock: Clock;
  private readonly recent: Record<PlayerKey, Recent[]> = { p1: [], p2: [], p3: [], p4: [] };
  private readonly traffic: Record<PlayerKey, { up: number; down: number; dropped: number; upKbps: number; downKbps: number; at: number }>;
  private readonly seats: Record<PlayerKey, SeatWatch> = { p1: new SeatWatch(), p2: new SeatWatch(), p3: new SeatWatch(), p4: new SeatWatch() };
  private readonly queueDepth: Record<PlayerKey, number> = { p1: 0, p2: 0, p3: 0, p4: 0 };
  private described: Record<PlayerKey, string> = { p1: '', p2: '', p3: '', p4: '' };
  private batching = false;
  private ticks = 0;
  private tickMark = { ticks: 0, at: 0 };
  /** The server's actual tick rate. Well under 60 means this machine is overloaded and the numbers are not to be trusted. */
  serverHz = 0;
  /** The longest the lab's own event loop stalled in the last second (ms). */
  loopDelayMs = 0;
  private readonly loop = monitorEventLoopDelay({ resolution: 5 });
  private closing = false;
  private readonly outboundSeen = new WeakMap<Session, OutboundStats>();
  private tourDone: ((completed: boolean) => void) | null = null;

  constructor(private readonly options: LabOptions) {
    this.clock = options.clock ?? realClock;
    this.recorder = new Recorder(() => this.clock.now());
    const zero = () => ({ up: 0, down: 0, dropped: 0, upKbps: 0, downKbps: 0, at: this.clock.now() });
    this.traffic = { p1: zero(), p2: zero(), p3: zero(), p4: zero() };
    this.runner = new TourRunner(
      {
        stepStarted: (step, index) => this.startStep(step, index),
        run: (line) => this.execute(line, 'tour'),
        finished: (completed) => this.tourFinished(completed),
      },
      this.clock,
    );
    this.inputPolicy = options.host.game.options.inputPolicy ?? DEFAULT_INPUT_POLICY;
    const configured = options.host.game.options.lagCompensation;
    this.compensation = compensationName(configured === undefined ? DEFAULT_LAG_COMPENSATION : configured);
    this.recorder.begin('Interactive', summaryText(options.network.conditions), 2);
    this.loop.enable();
  }

  // --- commands -----------------------------------------------------------------------------------------------------------------

  /** Runs one command line and returns what to tell whoever typed it. */
  execute(line: string, source: 'user' | 'tour' = 'user'): string {
    const parsed = parseCommand(line);
    if (!parsed.ok) return `error: ${parsed.error}`;
    try {
      const reply = this.apply(parsed.command);
      // A change typed by hand is its own stretch of measurement; a tour's events are part of the step they happen in.
      if (source === 'user' && ['net', 'preset', 'stall', 'blackout', 'drop', 'clear'].includes(parsed.command.type)) {
        this.recorder.begin(`${this.runner.tour ? `${this.currentStep()?.title} + ` : ''}${line.trim()}`, summaryText(this.options.network.conditions), 1);
      }
      if (source === 'user') this.options.log(`> ${line.trim()}`);
      return reply;
    } catch (e) {
      return `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private apply(command: Command): string {
    const { network, presets, tours } = this.options;
    switch (command.type) {
      case 'net':
      case 'stall':
      case 'blackout':
      case 'drop':
      case 'clear':
        network.apply(command);
        return summaryText(network.conditions);
      case 'preset': {
        const commands = expandPreset(command, presets);
        this.batch(() => commands.forEach((c) => this.apply(c)));
        return summaryText(network.conditions);
      }
      case 'view':
        this.view = command.view;
        this.publishState();
        return `view ${this.view}`;
      case 'overlay':
        for (const kind of command.kinds) this.overlays[kind] = command.on;
        this.publishState();
        return `overlays: ${Object.entries(this.overlays).filter(([, on]) => on).map(([k]) => k).join(', ') || 'none'}`;
      case 'bot':
        for (const p of command.targets) this.bots[p] = command.on;
        this.publishState();
        return command.on ? 'autopilot on' : 'autopilot off: click that view and fly with the keyboard';
      case 'predict':
        for (const p of command.targets) this.prediction[p] = command.strategy;
        for (const p of command.targets) this.recorder.addEvent(p, `prediction: ${command.strategy}`);
        this.publishState();
        return `prediction ${PLAYERS.map((p) => `${p}=${this.prediction[p]}`).join(' ')}`;
      case 'interp':
        for (const p of command.targets) this.interpolation[p] = command.strategy;
        for (const p of command.targets) this.recorder.addEvent(p, `interpolation: ${command.strategy}`);
        this.publishState();
        return `interpolation ${PLAYERS.map((p) => `${p}=${this.interpolation[p]}`).join(' ')}`;
      case 'inputs':
        this.setInputPolicy(command.policy);
        return `server input policy: ${command.policy}`;
      case 'compensate':
        this.setCompensation(command.name);
        return `server lag compensation: ${command.name}`;
      case 'tour': {
        if (command.action !== 'run') {
          if (command.action === 'list') return [...tours.values()].map((t) => `  ${t.name.padEnd(10)} ${t.title}`).join('\n');
          this.runner.stop();
          return 'tour stopped';
        }
        const tour = tours.get(command.name);
        if (!tour) throw new Error(`no tour "${command.name}" (${[...tours.keys()].join(', ')})`);
        this.startTour(tour);
        return `running ${tour.title}`;
      }
      case 'mark':
        this.notify({ title: 'Mark', lines: [command.text], kind: 'event' });
        for (const p of PLAYERS) this.recorder.addEvent(p, `mark: ${command.text}`);
        return 'marked';
      case 'status':
        return [
          `conditions: ${summaryText(network.conditions)}`,
          `tour: ${this.runner.tour ? `${this.runner.tour.name}, step ${this.runner.index + 1}/${this.runner.tour.steps.length}, ${Math.ceil(this.runner.secondsLeft)} s left` : 'none'}`,
          `view: ${this.view}`,
          `server tick rate: ${this.serverHz.toFixed(1)} Hz, lab event loop worst stall ${this.loopDelayMs.toFixed(0)} ms (last half second)`,
          ...PLAYERS.map((p) => `  ${p} ${PLAYER_NAMES[p].padEnd(8)} ${this.seats[p].connected ? 'connected' : 'away'}${this.bots[p] ? '' : ' (manual)'}`),
        ].join('\n');
      case 'stats':
        return this.statsTable();
      case 'report':
        return `report written to ${this.options.writeReport(this.recorder, this.runner.tour?.name ?? 'interactive')}`;
      case 'help':
        return HELP;
      case 'quit':
        return 'quit';
    }
  }

  /** Every room now, and every room created from now on. */
  setInputPolicy(policy: InputPolicy): void {
    this.inputPolicy = policy;
    this.options.host.game.options.inputPolicy = policy;
    for (const room of this.options.host.game.rooms.values()) room.setInputPolicy(policy);
    for (const p of PLAYERS) this.recorder.addEvent(p, `server input policy: ${policy}`);
    this.publishState();
  }

  /** Every room now, and every room created from now on. Shots already in flight keep what they had. */
  setCompensation(name: string): void {
    const value = parseCompensation(name);
    this.compensation = compensationName(value);
    this.options.host.game.options.lagCompensation = value;
    for (const room of this.options.host.game.rooms.values()) room.lagCompensation = value;
    for (const p of PLAYERS) this.recorder.addEvent(p, `server lag compensation: ${this.compensation}`);
    this.publishState();
  }

  // --- tours ----------------------------------------------------------------------------------------------------------------------

  /** Runs a tour, measuring it from scratch. Resolves true when it completes, false when stopped. */
  startTour(tour: Tour): Promise<boolean> {
    this.runner.stop();
    this.recorder.reset();
    this.options.network.reseed(tour.seed);
    return new Promise((resolve) => {
      this.tourDone = resolve;
      this.runner.start(tour);
    });
  }

  private currentStep(): TourStep | undefined {
    return this.runner.tour?.steps[this.runner.index];
  }

  private startStep(step: TourStep, index: number): void {
    const tour = this.runner.tour as Tour;
    // One change to the packet layer, not a clean link and then the step's own (network.ts transaction).
    this.batch(() =>
      this.options.network.transaction(() => {
        this.execute('clear all', 'tour');
        for (const line of step.set ?? []) {
          const reply = this.execute(line, 'tour');
          if (reply.startsWith('error')) this.options.log(`${line}: ${reply}`);
        }
      }),
    false);
    const conditions = summaryText(this.options.network.conditions);
    this.recorder.begin(step.title, conditions, step.settleSeconds ?? tour.settleSeconds);
    this.notify({ title: `${tour.title} · ${index + 1}/${tour.steps.length}: ${step.title}`, lines: conditions.split(' | '), kind: 'step' });
    this.publishState();
  }

  private tourFinished(completed: boolean): void {
    this.recorder.end();
    const done = this.tourDone;
    this.tourDone = null;
    this.batch(() => this.execute('clear all', 'tour'), false);
    this.notify({ title: completed ? 'Tour finished' : 'Tour stopped', lines: ['Network restored to clean.'], kind: 'step' });
    this.publishState();
    done?.(completed);
  }

  // --- what changed -------------------------------------------------------------------------------------------------------------------

  private batch(fn: () => void, announce = true): void {
    const was = this.batching;
    this.batching = true;
    try {
      fn();
    } finally {
      this.batching = was;
    }
    if (!was) this.conditionsChanged(announce);
  }

  /** The network calls this on every change, timed restores included. */
  conditionsChanged(announce = true): void {
    if (this.batching) return;
    const lines: string[] = [];
    for (const p of PLAYERS) {
      const now = describePlayer(this.options.network.conditions[p]).join('; ');
      if (now !== this.described[p]) lines.push(`${p.toUpperCase()} ${PLAYER_NAMES[p]}: ${now || 'link restored'}`);
      this.described[p] = now;
    }
    if (lines.length === 0) return;
    if (announce) this.notify({ title: 'Network conditions changed', lines, kind: 'change' });
    this.publishState();
  }

  private notify(notice: Notice): void {
    if (this.closing) return;
    this.options.send('viewer', { t: 'notice', ...notice });
    this.options.log(`${notice.title}: ${notice.lines.join(' | ')}`);
  }

  state(): LabState {
    const tour = this.runner.tour;
    return {
      conditions: this.options.network.conditions,
      view: this.view,
      overlays: this.overlays,
      bots: this.bots,
      prediction: this.prediction,
      inputPolicy: this.inputPolicy,
      compensation: this.compensation,
      interpolation: this.interpolation,
      tour: tour
        ? { name: tour.name, title: tour.title, step: this.runner.index + 1, steps: tour.steps.length, stepTitle: this.currentStep()?.title ?? '', secondsLeft: Math.ceil(this.runner.secondsLeft) }
        : null,
      tours: [...this.options.tours.values()].map((t) => ({ name: t.name, title: t.title })),
    };
  }

  publishState(): void {
    const state = this.state();
    this.options.send('viewer', { t: 'state', state });
    this.options.send('client', { t: 'state', state });
  }

  // --- measurements --------------------------------------------------------------------------------------------------------------------

  onSample(player: PlayerKey, sample: ClientSample): void {
    // Every page shares one window, so P1 speaks for all of them.
    if (player === 'p1' && (sample.hiddenMs ?? 0) >= 1000) {
      this.options.log(`The lab window was hidden for ${(sample.hiddenMs / 1000).toFixed(1)} s and drew nothing: keep it open (it may be covered, not minimized). Its samples are left out, and a step that lost more than a quarter of them is marked DISTURBED.`);
    }
    this.recorder.addSample(player, sample);
    const now = this.clock.now();
    const list = this.recent[player];
    list.push({ at: now, sample });
    while (list.length && now - (list[0] as Recent).at > DIAG_WINDOW_MS) list.shift();
  }

  onClientEvent(player: PlayerKey, text: string): void {
    this.recorder.addEvent(player, text);
    this.notify({ title: `${player.toUpperCase()} ${PLAYER_NAMES[player]}`, lines: [text], kind: 'event' });
  }

  /**
   * The server's line names an address, not a player (all four are this machine), so it only goes to the log and a card.
   * The player it was is in the report anyway: that client records the close and its reason.
   */
  onServerLog(line: string): void {
    this.notify({ title: 'Server', lines: [line], kind: 'event' });
  }

  private room(): Room | null {
    let best: Room | null = null;
    for (const room of this.options.host.game.rooms.values()) if (!best || room.members.length > best.members.length) best = room;
    return best;
  }

  /** Call after every server tick. */
  onServerTick(): void {
    this.ticks++;
    const room = this.room();
    const sessions = [...this.options.host.game.sessions];
    for (const p of PLAYERS) {
      const named = room?.members.filter((m) => m.name === PLAYER_NAMES[p]) ?? [];
      const member = named.find((m) => m.connected) ?? named[0];
      this.watchSeat(p, named.map((m) => seatView(m, room)));
      if (!member || !room || room.phase !== 'playing' || member.ship === null) continue;
      this.queueDepth[p] = member.queue.length;
      this.recorder.addServerTick(p, member.queue.length, member.connected && member.starved > 0);
      const strikes = sessions.find((s) => s.member === member)?.strikes ?? 0;
      // The server closes a connection after 30 strikes; say so while there is still time to see it coming.
      if (strikes === 10 || strikes === 25) this.recorder.addEvent(p, `server has ${strikes} strikes against this connection (rate limit or bad messages)`);
    }

    // Often enough that a pause of the browser, or of anything between the lab and it, shows (recorder.ts CLOCK_INTERVAL_MS).
    if (this.ticks % CLOCK_EVERY_TICKS === 0) {
      const clock: ToPage = {
        t: 'clock',
        tick: room?.tickCount ?? 0,
        at: Date.now(),
        roomCode: room?.code ?? null,
        mode: room?.mode ?? 'coop',
        phase: room?.phase ?? 'lobby',
      };
      this.options.send('client', clock);
      this.options.send('viewer', clock);
    }

    const sim = room?.sim;
    if (!room || !sim) return;
    if (this.options.arena === 'empty') {
      sim.asteroids.length = 0;
      sim.ufos.length = 0;
      sim.ufoShots.length = 0;
      sim.powerups.length = 0;
      sim.spawner.spawnTimer = -1e9;
      sim.ufoSpawner.enabled = false;
    }
    this.tallyCombat(room, sim);
    // A dead ship watches until the round ends, and a spectator exercises nothing.
    if (this.options.keepFlying !== false && room.phase === 'playing') {
      for (const p of sim.players) if (p.lives === 1) p.lives = PLAYER_LIVES;
    }
    // Lab-only reach into the room, so the truth carries the very ids the clients see.
    const encoder = (room as unknown as { encoder: SnapshotEncoder }).encoder;
    if (room.phase === 'playing') {
      this.options.send('client', {
        t: 'truth',
        tick: room.tickCount,
        round: room.round,
        ships: sim.players.filter((p) => p.lives > 0).map((p) => [p.playerNumber, p.position.x, p.position.y, p.lives * 2 + (p.isRespawning ? 1 : 0)]),
        ast: sim.asteroids.filter((a) => a.alive).map((a) => [encoder.idOf(a), a.position.x, a.position.y, a.radius]),
      });
    }
    if (this.ticks % 2 === 0) {
      const colorOf = new Map(room.members.map((m) => [m.ship, m.color]));
      this.options.send('server-view', { t: 'world', round: room.round, tick: room.tickCount, world: encoder.encodeWorld(sim, (n) => colorOf.get(n) ?? 0, []) });
    }
  }

  /**
   * Shots and beams fired, and the ship hits they made, per player, from the simulation's own events (the room hands its events to
   * snapshots and forgets them, so the lab takes them from each step). A projectile hit is matched to the shot that made it (the
   * hitter's shot that died in that step nearest the victim) and named by its snapshot id, so the recorder can set the server's
   * hits against the ones each shooter's page drew, shot by shot.
   */
  private tallyCombat(room: Room, sim: GameSim): void {
    if (!this.tapped.has(sim)) {
      this.tapped.add(sim);
      const step = sim.stepAll.bind(sim);
      sim.stepAll = (...a: Parameters<GameSim['stepAll']>) => {
        const flying = sim.shots.filter((s) => s.alive);
        const events = step(...a);
        for (const e of events) {
          if (e.type !== 'player_hit' || e.source !== 'friendly_shot' || e.by === undefined) continue;
          const victim = sim.playerByNumber(e.player ?? -1);
          let best: (typeof flying)[number] | null = null;
          let bestD = Infinity;
          for (const shot of flying) {
            if (shot.owner !== e.by || shot.alive) continue;
            const d = victim ? Math.hypot(shot.position.x - victim.position.x, shot.position.y - victim.position.y) : 0;
            if (d < bestD) {
              bestD = d;
              best = shot;
            }
          }
          // The encoder of the round being played (lab-only reach, as for the truth).
          const encoder = (room as unknown as { encoder: SnapshotEncoder }).encoder;
          if (best) this.hitShots.push({ by: e.by, id: `${room.round}:${encoder.idOf(best)}` });
        }
        this.stepEvents.push(...events);
        return events;
      };
    }
    const events = this.stepEvents.splice(0);
    const hits = this.hitShots.splice(0);
    if (room.phase !== 'playing' || events.length === 0) return;
    const keyOf = (ship: number | undefined): PlayerKey | null => {
      const member = room.members.find((m) => m.ship === ship);
      return PLAYERS.find((p) => member && PLAYER_NAMES[p] === member.name) ?? null;
    };
    for (const e of events) {
      if (e.type === 'shot_fired' || e.type === 'laser_fired') {
        const key = keyOf(e.player);
        if (key) this.recorder.addCombat(key, e.type === 'shot_fired' ? { shots: 1 } : { lasers: 1 });
      } else if (e.type === 'player_hit' && (e.source === 'friendly_shot' || e.source === 'friendly_laser')) {
        const by = keyOf(e.by);
        const victim = keyOf(e.player);
        if (by) this.recorder.addCombat(by, e.source === 'friendly_shot' ? { shotHits: 1 } : { laserHits: 1 });
        if (victim) this.recorder.addCombat(victim, { taken: 1 });
      }
    }
    for (const hit of hits) {
      const by = keyOf(hit.by);
      if (by) this.recorder.addHitShot(by, hit.id);
    }
  }

  private readonly hitShots: Array<{ by: number; id: string }> = [];
  private readonly tapped = new WeakSet<GameSim>();
  private readonly stepEvents: SimEvent[] = [];

  private watchSeat(player: PlayerKey, seats: SeatView[]): void {
    for (const event of this.seats[player].observe(seats)) {
      this.recorder.addEvent(player, event);
      const notice = SEAT_NOTICES.find(([start]) => event.startsWith(start));
      if (notice) this.notify({ title: `${player.toUpperCase()} ${PLAYER_NAMES[player]}`, lines: [notice[1]], kind: 'event' });
    }
  }

  /** Call about twice a second: traffic rates, live diagnostics, the tour clock. */
  poll(): void {
    const now = this.clock.now();
    this.pollHost(now);
    const players = {} as Record<PlayerKey, Diagnostics>;
    for (const p of PLAYERS) {
      const counters = this.options.network.counters(p);
      const t = this.traffic[p];
      const seconds = (now - t.at) / 1000;
      const up = counters.upBytes - t.up;
      const down = counters.downBytes - t.down;
      const dropped = counters.upDropped + counters.downDropped - t.dropped;
      this.recorder.addTraffic(p, up, down, dropped);
      if (seconds > 0) Object.assign(t, { upKbps: (up * 8) / seconds / 1000, downKbps: (down * 8) / seconds / 1000 });
      Object.assign(t, { up: counters.upBytes, down: counters.downBytes, dropped: counters.upDropped + counters.downDropped, at: now });
      players[p] = this.diagnostics(p);
      this.pollOutbound(p);
    }
    this.options.send('viewer', { t: 'diag', players, host: { serverHz: this.serverHz, stallMs: this.loopDelayMs } });
    if (this.runner.tour) this.publishState();
  }

  /** The server's outbound queue for a player's current connection: what it did since the last reading (a new connection counts from zero). */
  private pollOutbound(player: PlayerKey): void {
    const room = this.room();
    const named = room?.members.filter((m) => m.name === PLAYER_NAMES[player]) ?? [];
    const member = named.find((m) => m.connected);
    const session = member ? [...this.options.host.game.sessions].find((s) => s.member === member) : undefined;
    if (!session) return;
    const view = session.outbound.view();
    const before = this.outboundSeen.get(session);
    const delta = { ...view.stats };
    if (before) for (const key of Object.keys(delta) as Array<keyof OutboundStats>) delta[key] -= before[key];
    this.outboundSeen.set(session, { ...view.stats });
    this.recorder.addOutbound(player, delta, view);
  }

  private pollHost(now: number): void {
    const stall = this.loop.max / 1e6;
    this.loop.reset();
    this.recorder.addHost(this.ticks - this.tickMark.ticks, (now - this.tickMark.at) / 1000, stall);
    this.serverHz = ((this.ticks - this.tickMark.ticks) * 1000) / Math.max(1, now - this.tickMark.at);
    this.tickMark = { ticks: this.ticks, at: now };
    this.loopDelayMs = stall;
  }

  diagnostics(player: PlayerKey): Diagnostics {
    const now = this.clock.now();
    const window = this.recent[player].filter((r) => now - r.at <= DIAG_WINDOW_MS).map((r) => r.sample);
    const all = (pick: (s: ClientSample) => number[]): number[] => window.flatMap(pick);
    const frames = stats(all((s) => s.frameMs));
    const buffer = all((s) => s.bufferMs);
    const last = window[window.length - 1];
    return {
      connected: this.seats[player].connected,
      fps: frames ? 1000 / frames.mean : 0,
      frameP95Ms: frames?.p95 ?? 0,
      snapshotAgeMs: stats(all((s) => s.snapshotAgeMs))?.p50 ?? 0,
      bufferMs: stats(buffer)?.p50 ?? 0,
      starvedPct: buffer.length ? (100 * buffer.filter((v) => v < 0).length) / buffer.length : 0,
      predictionErrorPx: stats(all((s) => s.predictionErrorPx))?.p95 ?? 0,
      reconcilePx: stats(all((s) => s.reconcilePx))?.max ?? 0,
      jumps: all((s) => s.ownJumpsPx).length + all((s) => s.remoteJumpsPx).length + all((s) => s.worldJumpsPx).length,
      rttMs: last?.rttMs ?? null,
      downKbps: this.traffic[player].downKbps,
      upKbps: this.traffic[player].upKbps,
      serverQueue: this.queueDepth[player],
      dropped: this.options.network.counters(player).upDropped + this.options.network.counters(player).downDropped,
    };
  }

  statsTable(): string {
    const head = '     fps  age ms  buf ms  starved%  pred px  recon px  jumps  rtt ms  down kb/s  up kb/s';
    const n = (v: number | null, w: number, places = 0): string => (v === null ? '-' : v.toFixed(places)).padStart(w);
    const rows = PLAYERS.map((p) => {
      const d = this.diagnostics(p);
      return `${p}${d.connected ? ' ' : '!'}${n(d.fps, 5)}${n(d.snapshotAgeMs, 8)}${n(d.bufferMs, 8)}${n(d.starvedPct, 10)}${n(d.predictionErrorPx, 9, 1)}${n(d.reconcilePx, 10, 1)}${n(d.jumps, 7)}${n(d.rttMs, 8)}${n(d.downKbps, 11)}${n(d.upKbps, 9)}`;
    });
    return [head, ...rows, `(last ${DIAG_WINDOW_MS / 1000} s; "!" = not connected; long frame = over ${LONG_FRAME_MS} ms)`].join('\n');
  }

  dispose(): void {
    // Pages going away as the lab shuts down are not news.
    this.closing = true;
    this.loop.disable();
    this.runner.stop();
  }
}
