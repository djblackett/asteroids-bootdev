import { PLAYER_RADIUS, SCREEN_HEIGHT, SCREEN_WIDTH } from '../../core/constants';
import { GameSim, type SimEvent } from '../../core/game';
import type { Vec2 } from '../../core/math';
import { NO_INPUT, type PlayerInput, type PlayerState } from '../../core/player';
import { seededRng } from '../../core/rng';
import { FIXED_DT } from '../../replay/constants';
import {
  MAX_PLAYERS_PER_ROOM,
  MAX_SEQ_JUMP,
  CATCHUP_CUSHION,
  CATCHUP_MAX_DEBT,
  SERVER_INPUT_STARVE_TICKS,
  SERVER_QUEUE_TRIM_TO,
  SERVER_TICK_RATE,
  SNAPSHOT_EVERY_TICKS,
  DEFAULT_INPUT_POLICY,
  decodeInput,
  idleCommand,
  inputQueueLimit,
  type InputPolicy,
  type InputTuple,
  type MemberInfo,
  type RoomInfo,
  type RoomMode,
  type RoomPhase,
  type RoomSummary,
  type RoundResult,
  type ServerMessage,
} from '../protocol';
import { SnapshotEncoder } from '../snapshotCodec';
import { shipRewindOf, type LagCompensation } from './compensation';
import { snapshotFrame, type SnapshotOffer } from './outbound';

/** Versus: what a ship earns for costing another ship a life with a shot or the Laser Beam. */
export const SHIP_KILL_POINTS = 250;
/** Co-op: seconds of protection a player keeps after resuming a seat they were away from. */
export const AWAY_RETURN_PROTECTION = 2;
/**
 * A room with bots: a round ends when the person (or people) flying have touched no control for this long (90 s), and when it has
 * lasted this long (30 min) whatever happens. Without the first a person who walked away would leave their bots playing for as
 * long as the bots stay alive; neither applies to a room of people only.
 */
export const BOT_ROOM_AWAY_TICKS = 90 * SERVER_TICK_RATE;
export const BOT_ROOM_MAX_ROUND_SECONDS = 30 * 60;
/** Versus: the bonus for being the last ship flying when a round ends. */
export const LAST_STANDING_BONUS = 500;

/**
 * Queued input beyond `inputQueueLimit` (100 ms, plus any ticks owed under `catchup`) means the client's clock runs fast or it
 * burst after a stall: the oldest commands are dropped.
 */
const QUEUE_TRIM_TO = SERVER_QUEUE_TRIM_TO;
/** A connected client that sends nothing for this long (a hidden tab, a frozen browser) lets go of its controls. */
const INPUT_STARVE_TICKS = SERVER_INPUT_STARVE_TICKS;
/** A press the queue skipped over is still played if it is no older than this: a late packet, not a stall. */
const PRESS_MEMORY_TICKS = INPUT_STARVE_TICKS;
/** The controls that are presses: a tap can fall wholly inside the commands a trim drops. */
const PRESSES = ['shoot', 'laser', 'boost'] as const;

export interface RoomTiming {
  countdownTicks: number;
  resultsTicks: number;
  /** How long a dropped connection keeps its seat (and its ship) before the member is removed. */
  disconnectGraceTicks: number;
}

export const DEFAULT_TIMING: RoomTiming = {
  countdownTicks: 3 * SERVER_TICK_RATE,
  resultsTicks: 8 * SERVER_TICK_RATE,
  disconnectGraceTicks: 15 * SERVER_TICK_RATE,
};

/** Where a room's messages go. The server binds it to a member's current connection, if any. */
export interface MemberLink {
  send(message: ServerMessage | string): void;
  /** A snapshot, which a newer one may supersede before it is written (outbound.ts). Absent: sent whole with `send`. */
  snapshot?(offer: SnapshotOffer): void;
}

interface QueuedInput {
  seq: number;
  input: PlayerInput;
  /** The render tick the client's screen showed when it sampled this command (for lag compensation), if it said. */
  view?: number;
}

/** A client instance and its connection attempt number (see the `hello` message). */
export interface Claim {
  k: string;
  n: number;
}

export class Member {
  /** The current connection; null while disconnected (the seat is kept for the grace period). */
  link: MemberLink | null;
  ship: number | null = null;
  wins = 0;
  /** Room tick at which the connection dropped; null while connected. */
  disconnectedAt: number | null = null;
  readonly queue: QueuedInput[] = [];
  lastInput: PlayerInput = NO_INPUT;
  /** Highest sequence number received from this member (-1: none). */
  lastSeq = -1;
  /** Highest sequence number applied by the simulation (-1: none). */
  ack = -1;
  /** Ticks in a row this member's queue was empty. */
  starved = 0;
  /** `catchup`: ticks this member's ship went without a command and may still make up. */
  debt = 0;
  /** Presses among the commands a trim dropped, by the sequence number they were made at. */
  skipped: Partial<Record<(typeof PRESSES)[number], number>> = {};
  /** The connection attempt that holds this seat. */
  claim: Claim | null = null;
  /** An AI teammate, seated by the room's host (docs/multiplayer-bots.md). Set by the server, never by anything a client says. */
  bot = false;
  /** A bot's simulated network condition (development servers only). */
  profile: string | undefined;

  constructor(
    readonly id: string,
    readonly token: string,
    public name: string,
    readonly color: number,
    link: MemberLink,
    readonly joinOrder: number,
  ) {
    this.link = link;
  }

  get connected(): boolean {
    return this.link !== null;
  }
}

export interface RoomInit {
  code: string;
  mode: RoomMode;
  public: boolean;
  timing?: Partial<RoomTiming>;
  /** Seeds every round's simulation (tests); random otherwise. */
  seed?: number;
  random?: () => number;
  /** How late commands are handled (default `catchup`). */
  inputPolicy?: InputPolicy;
  /** Ship-versus-ship lag compensation (default none here; a `GameServer` passes its own, compensation.ts). */
  lagCompensation?: LagCompensation | null;
  /** Seats in the room (default `MAX_PLAYERS_PER_ROOM`). */
  maxPlayers?: number;
  /** One line per notable event (joins, drops, rounds), for the operator's log. Names are sanitised; no tokens, no addresses. */
  log?: (line: string) => void;
}

/** Whether a command presses anything or steers (a ship left alone sends all zeros). */
function isTouch(input: PlayerInput): boolean {
  return input.rotate !== 0 || input.move !== 0 || input.shoot || input.laser || input.boost || input.steer !== undefined;
}

/** A violation the caller should count against the connection. */
export type InputVerdict = 'ok' | 'ignored' | 'violation';

/**
 * One multiplayer room: its members, and while a round is on, the one authoritative `GameSim` every client watches. The room is
 * stepped by `tick()`, exactly once per server tick (60 Hz); it never reads a clock, so tests can drive it tick by tick.
 *
 * Every member's ship is driven by exactly one input command per tick, taken in order from that member's queue (the client sends
 * one per tick it simulates). An empty queue repeats the last command, so a late packet stalls nothing. The last applied sequence
 * number goes back in every snapshot (`ack`) for the client to reconcile its prediction against.
 */
export class Room {
  readonly code: string;
  readonly public: boolean;
  readonly maxPlayers: number;
  mode: RoomMode;
  phase: RoomPhase = 'lobby';
  round = 0;
  phaseTicks = 0;
  readonly members: Member[] = [];
  sim: GameSim | null = null;
  lastResult: RoundResult | null = null;
  /** Ticks since the room was created. */
  tickCount = 0;
  /** How late commands are handled; clients are told, and predict accordingly. Can change at any time (the lab does). */
  inputPolicy: InputPolicy;
  /** Ship-versus-ship lag compensation, or null. Can change at any time (the lab does); applies to shots fired from then on. */
  lagCompensation: LagCompensation | null;

  private readonly timing: RoomTiming;
  private readonly logLine: ((line: string) => void) | undefined;
  private lastHostId = '';
  private readonly seed: number | undefined;
  private readonly random: () => number;
  private encoder = new SnapshotEncoder();
  private pendingEvents: SimEvent[] = [];
  private nextShip = 1;
  private shipsAtStart = 0;
  private joinCounter = 0;
  private dirty = false;
  /** Whether anybody touched a control this round. A round nobody played does not lead to another (see `tick`). */
  private played = false;
  /** The room tick at which a person last touched a control (or joined the round): a room with bots ends a round nobody is flying. */
  private humanActiveAt = 0;
  /** Set when the room itself ended the round (see `checkBotRoomLimits`), else null: the result then says why. */
  private endedBecause: string | null = null;

  constructor(init: RoomInit) {
    this.code = init.code;
    this.mode = init.mode;
    this.public = init.public;
    this.maxPlayers = Math.max(1, Math.min(MAX_PLAYERS_PER_ROOM, init.maxPlayers ?? MAX_PLAYERS_PER_ROOM));
    this.logLine = init.log;
    this.timing = { ...DEFAULT_TIMING, ...init.timing };
    this.seed = init.seed;
    this.random = init.random ?? Math.random;
    this.inputPolicy = init.inputPolicy ?? DEFAULT_INPUT_POLICY;
    this.lagCompensation = init.lagCompensation ?? null;
  }

  setInputPolicy(policy: InputPolicy): void {
    if (policy === this.inputPolicy) return;
    this.inputPolicy = policy;
    for (const m of this.members) m.debt = 0;
    this.dirty = true;
  }

  /** The host is the earliest-joined person still connected; a bot is never the host. */
  get host(): Member | null {
    return this.members.find((m) => m.connected && !m.bot) ?? this.members.find((m) => !m.bot) ?? null;
  }

  /** Seated people (bots excluded). A room none of whom are people is over: bots never keep a room alive. */
  get humans(): number {
    let n = 0;
    for (const m of this.members) if (!m.bot) n++;
    return n;
  }

  get bots(): number {
    return this.members.length - this.humans;
  }

  get full(): boolean {
    return this.members.length >= this.maxPlayers;
  }

  get empty(): boolean {
    return this.members.length === 0;
  }

  private note(line: string): void {
    this.logLine?.(`room ${this.code}: ${line}`);
  }

  memberById(id: string): Member | undefined {
    return this.members.find((m) => m.id === id);
  }

  // --- membership -----------------------------------------------------------------------------------------------------------

  /** Adds a member (the caller has checked `full`). In co-op a member who arrives mid-round flies at once; in versus they watch until the next round. */
  addMember(id: string, token: string, name: string, link: MemberLink, bot = false): Member {
    const used = new Set(this.members.map((m) => m.color));
    let color = 0;
    while (used.has(color)) color++;
    const member = new Member(id, token, name, color, link, this.joinCounter++);
    member.bot = bot;
    this.members.push(member);
    if (this.phase === 'playing' && this.mode === 'coop') this.giveShip(member);
    this.dirty = true;
    this.note(`${name}${bot ? ' (bot)' : ''} joined (${this.members.length}/${this.maxPlayers})`);
    return member;
  }

  /** Removes a member at once (LEAVE, or the end of the disconnect grace). Their ship leaves the round; the host passes on. */
  removeMember(member: Member, reason: 'left' | 'removed'): void {
    const index = this.members.indexOf(member);
    if (index < 0) return;
    this.members.splice(index, 1);
    if (member.ship !== null && this.sim) this.pendingEvents.push(...this.sim.removePlayer(member.ship));
    member.ship = null;
    this.note(`${member.name} ${reason === 'left' ? 'left' : 'lost their seat (away too long)'} (${this.members.length} remain)`);
    member.link?.send({ t: 'left', reason });
    member.link = null;
    if (this.members.length === 0) {
      this.sim = null;
      this.phase = 'lobby';
    } else if (this.phase === 'playing') {
      this.checkRoundEnd();
    }
    this.dirty = true;
  }

  /** The member's connection dropped: their seat and ship stay (the ship drifts with no input) until they resume or the grace runs out. */
  disconnect(member: Member): void {
    if (!member.connected) return;
    member.link = null;
    member.disconnectedAt = this.tickCount;
    this.clearInput(member);
    this.dirty = true;
    this.note(`${member.name} dropped`);
    this.protectAway(member);
  }

  /**
   * Co-op: a ship nobody is flying is protected for the whole grace period (shown flickering, like a respawn). A dropped
   * connection should not cost the team the lives the ship would lose drifting in the field: in the lab's four-home tour a player
   * who was away for 8 s came back with two of their three lives gone. The protection is only for the seat's grace; it also ends
   * `AWAY_RETURN_PROTECTION` seconds after they come back. Versus is left as it was (there, going away would be a way to be safe).
   */
  private protectAway(member: Member): void {
    if (this.mode !== 'coop' || !this.sim || member.ship === null) return;
    const ship = this.sim.playerByNumber(member.ship);
    if (!ship || ship.lives <= 0) return;
    ship.isRespawning = true;
    ship.respawnTimer = Math.max(ship.respawnTimer, this.timing.disconnectGraceTicks / SERVER_TICK_RATE + 1);
  }

  /** A dropped member is back on a new connection, with everything they had. */
  reconnect(member: Member, link: MemberLink): void {
    member.link = link;
    member.disconnectedAt = null;
    this.clearInput(member);
    // The new connection numbers its inputs from scratch.
    member.lastSeq = -1;
    member.ack = -1;
    // Dropped while a round was beginning, so it began without them: in co-op they join it now, as a newcomer would.
    if (this.phase === 'playing' && this.mode === 'coop' && member.ship === null) this.giveShip(member);
    else if (this.mode === 'coop' && this.sim && member.ship !== null) {
      // The protection given while away shrinks to a moment to find their bearings.
      const ship = this.sim.playerByNumber(member.ship);
      if (ship?.isRespawning) ship.respawnTimer = Math.min(ship.respawnTimer, AWAY_RETURN_PROTECTION);
    }
    this.dirty = true;
    this.note(`${member.name} resumed`);
  }

  // --- host commands ----------------------------------------------------------------------------------------------------------

  isHost(member: Member): boolean {
    return this.host === member;
  }

  /** The host starts the first round from the lobby. */
  start(): boolean {
    if (this.phase !== 'lobby') return false;
    this.beginCountdown();
    return true;
  }

  setMode(mode: RoomMode): boolean {
    if (this.phase !== 'lobby') return false;
    if (mode !== 'coop' && this.bots > 0) return false;
    this.mode = mode;
    this.dirty = true;
    return true;
  }

  // --- input ----------------------------------------------------------------------------------------------------------------

  /**
   * Queues a batch of commands, numbered `firstSeq`, `firstSeq + 1`, ..., the first made while the client's screen showed render tick
   * `view` (optional; lag compensation uses it). Commands the server already has (a duplicate or a replay)
   * are skipped; a jump far ahead of what this connection has sent is a violation and is refused whole. The tuples were validated
   * by `parseClientMessage`.
   */
  receiveInput(member: Member, firstSeq: number, commands: readonly InputTuple[], view?: number): InputVerdict {
    if (!member.connected) return 'ignored';
    if (member.lastSeq >= 0 && firstSeq > member.lastSeq + MAX_SEQ_JUMP) return 'violation';
    let accepted = false;
    commands.forEach((tuple, i) => {
      const seq = firstSeq + i;
      if (seq <= member.lastSeq) return;
      const input = decodeInput(tuple);
      if (!input) return;
      // A bot pressing things is not somebody playing: it must not keep a room that nobody is watching going.
      if (!member.bot && this.phase === 'playing' && isTouch(input)) {
        this.played = true;
        this.humanActiveAt = this.tickCount;
      }
      // Commands are sampled a tick apart, so the screen each one was made by is a tick later than the one before.
      member.queue.push(view === undefined ? { seq, input } : { seq, input, view: view + i });
      member.lastSeq = seq;
      accepted = true;
    });
    if (member.queue.length > inputQueueLimit(this.inputPolicy, member.debt)) {
      const dropped = member.queue.splice(0, member.queue.length - QUEUE_TRIM_TO);
      member.debt = 0;
      // A starved member's controls were already let go, so what it pressed back then is history, not intent.
      if (member.starved > INPUT_STARVE_TICKS) member.skipped = {};
      else for (const { seq, input } of dropped) for (const press of PRESSES) if (input[press]) member.skipped[press] = seq;
      const last = dropped[dropped.length - 1];
      if (last) {
        member.ack = last.seq;
        member.lastInput = last.input;
      }
    }
    return accepted ? 'ok' : 'ignored';
  }

  /**
   * This tick's input for a member's ship: the next queued command, else what the policy gives a starved ship (`idleCommand`).
   * Under `catchup`, a ship owed ticks takes a second queued command (`earlier` is the first). A disconnected ship gets none.
   * `acting`: the ship is in play. A ship that is out of the round cannot lose ticks it could have used, so it is owed none.
   */
  private nextInput(member: Member | undefined, acting: boolean): { input: PlayerInput | null; earlier: PlayerInput | null; view?: number } {
    if (!member || !member.connected) return { input: null, earlier: null };
    const next = member.queue.shift();
    if (next) {
      member.lastInput = next.input;
      member.ack = next.seq;
      member.starved = 0;
      const input = this.withSkippedPresses(member, next.input);
      const second = this.inputPolicy === 'catchup' && member.debt > 0 && member.queue.length > CATCHUP_CUSHION ? member.queue.shift() : undefined;
      if (!second) return { input, earlier: null, ...(next.view !== undefined ? { view: next.view } : {}) };
      member.debt--;
      member.lastInput = second.input;
      member.ack = second.seq;
      return { input: second.input, earlier: input, ...(second.view !== undefined ? { view: second.view } : {}) };
    }
    member.starved++;
    if (this.inputPolicy === 'catchup') member.debt = acting ? Math.min(member.debt + 1, CATCHUP_MAX_DEBT) : 0;
    // `trim` stands in a command of its own choosing; `catchup` has none (null: the ship waits, and the tick is owed instead).
    const input = this.inputPolicy === 'catchup' ? null : idleCommand(this.inputPolicy, member.starved, member.lastInput);
    if (member.starved > INPUT_STARVE_TICKS) member.lastInput = NO_INPUT;
    return { input, earlier: null };
  }

  /** `input`, plus any recent press the queue had to skip: it happens once, on this tick. */
  private withSkippedPresses(member: Member, input: PlayerInput): PlayerInput {
    let result = input;
    for (const press of PRESSES) {
      const seq = member.skipped[press];
      if (seq !== undefined && member.lastSeq - seq <= PRESS_MEMORY_TICKS) result = { ...result, [press]: true };
    }
    member.skipped = {};
    return result;
  }

  private clearInput(member: Member): void {
    member.debt = 0;
    member.queue.length = 0;
    member.lastInput = NO_INPUT;
    member.skipped = {};
  }

  // --- the clock --------------------------------------------------------------------------------------------------------------

  /** One server tick. */
  tick(): void {
    this.tickCount++;
    this.expireDisconnected();
    switch (this.phase) {
      case 'lobby':
        break;
      case 'countdown':
        if (--this.phaseTicks <= 0) this.beginRound();
        break;
      case 'playing':
        this.stepRound();
        break;
      case 'results':
        this.sim?.stepAll(FIXED_DT, []);
        if (--this.phaseTicks <= 0) {
          // Rounds follow each other while somebody is playing. Connected tabs nobody is flying (forgotten, or backgrounded: they
          // still answer pings) would otherwise keep a room simulating for ever: it waits in the lobby for the host instead.
          if (this.members.some((m) => m.connected && !m.bot) && this.played) this.beginCountdown();
          else this.toLobby();
        }
        break;
    }
    if (this.sim && this.tickCount % SNAPSHOT_EVERY_TICKS === 0 && (this.phase === 'playing' || this.phase === 'results')) {
      this.broadcastSnapshot();
    }
    if (this.dirty) {
      this.dirty = false;
      this.broadcastInfo();
    }
  }

  private expireDisconnected(): void {
    for (const member of this.members.slice()) {
      if (member.disconnectedAt !== null && this.tickCount - member.disconnectedAt >= this.timing.disconnectGraceTicks) {
        this.removeMember(member, 'removed');
      }
    }
  }

  private beginCountdown(): void {
    this.phase = 'countdown';
    this.phaseTicks = this.timing.countdownTicks;
    this.dirty = true;
  }

  private toLobby(): void {
    if (this.members.length > 0 && !this.played) this.note('nobody played that round: waiting in the lobby');
    this.phase = 'lobby';
    this.sim = null;
    for (const m of this.members) m.ship = null;
    this.dirty = true;
  }

  private beginRound(): void {
    this.round++;
    this.played = false;
    this.humanActiveAt = this.tickCount;
    this.endedBecause = null;
    const versus = this.mode === 'versus';
    const seed = this.seed !== undefined ? (this.seed + this.round) >>> 0 : Math.floor(this.random() * 2 ** 32) >>> 0;
    this.sim = new GameSim({
      rng: seededRng(seed),
      roster: 'dynamic',
      // `playerCount: 2` is "more than one ship": it is what lets friendly fire apply at all.
      config: { playerCount: 2, livesMode: 'independent', friendlyFire: versus, speed: [1, 1] },
      shipKillPoints: versus ? SHIP_KILL_POINTS : 0,
      revives: !versus,
      spawnPoint: (player, sim) => safestSpawn(player, sim),
    });
    this.encoder = new SnapshotEncoder();
    this.pendingEvents = [];
    this.nextShip = 1;
    for (const member of this.members) {
      member.ship = null;
      if (member.connected) this.giveShip(member);
    }
    this.shipsAtStart = this.sim.players.length;
    this.note(`round ${this.round} started: ${this.mode}, ${this.shipsAtStart} ship${this.shipsAtStart === 1 ? '' : 's'}, ${this.members.length} seated`);
    this.phase = 'playing';
    this.phaseTicks = 0;
    this.dirty = true;
  }

  private giveShip(member: Member): void {
    if (!this.sim) return;
    const number = this.nextShip++;
    this.sim.addPlayer(number);
    member.ship = number;
    if (!member.bot) this.humanActiveAt = this.tickCount;
    // Inputs queued before the ship existed (lobby, countdown) are stale.
    this.clearInput(member);
    this.dirty = true;
  }

  private stepRound(): void {
    const sim = this.sim;
    if (!sim) return;
    const byShip = new Map<number, Member>();
    for (const m of this.members) if (m.ship !== null) byShip.set(m.ship, m);
    const next = sim.players.map((p) => this.nextInput(byShip.get(p.playerNumber), p.lives > 0));
    const earlier = next.some((n) => n.earlier) ? next.map((n) => n.earlier) : undefined;
    const rewind = this.mode === 'versus' ? this.lagCompensation : null;
    sim.lagCompensation = rewind ? shipRewindOf(rewind) : null;
    // How far behind this step each shooter's screen was: the step being played now (snapshot ticks are the state after a step)
    // less the render tick it reported. A client that reports nothing, or a screen ahead of the server, gets none; the cap is the sim's.
    if (rewind) sim.viewLags = next.map((n) => (n.view !== undefined && Number.isFinite(n.view) ? Math.max(0, this.tickCount - n.view) : 0));
    this.pendingEvents.push(...sim.stepAll(FIXED_DT, next.map((n) => n.input), earlier));
    this.checkBotRoomLimits(sim);
    this.checkRoundEnd();
  }

  /** A room with bots does not play on for ever with nobody flying: see `BOT_ROOM_AWAY_TICKS`. A person who is out of lives is not "away". */
  private checkBotRoomLimits(sim: GameSim): void {
    if (this.bots === 0 || sim.isGameOver) return;
    const humanFlying = this.members.some((m) => !m.bot && m.connected && m.ship !== null && (sim.playerByNumber(m.ship)?.lives ?? 0) > 0);
    const away = humanFlying && this.tickCount - this.humanActiveAt >= BOT_ROOM_AWAY_TICKS;
    if (!away && sim.time < BOT_ROOM_MAX_ROUND_SECONDS) return;
    this.note(away ? 'nobody is flying: ending the round' : 'round time limit reached with bots: ending the round');
    // The simulation only knows how rounds end by play; why this one was stopped is the room's to say.
    this.endedBecause = away ? 'humans_away' : 'time_limit';
    this.pendingEvents.push(...sim.finish('all_eliminated'));
    // The next round starts only when somebody asks (the host), not by itself.
    this.played = false;
  }

  /** Versus ends when one ship is left of a round that started with several; any round ends when every ship is out. */
  private checkRoundEnd(): void {
    const sim = this.sim;
    if (!sim || this.phase !== 'playing') return;
    if (!sim.isGameOver && this.mode === 'versus' && this.shipsAtStart >= 2) {
      const alive = sim.players.filter((p) => p.lives > 0);
      if (alive.length <= 1) {
        const survivor = alive[0];
        if (survivor) survivor.score += LAST_STANDING_BONUS;
        this.pendingEvents.push(...sim.finish('last_ship_standing'));
      }
    }
    if (sim.players.length === 0 && !sim.isGameOver) this.pendingEvents.push(...sim.finish('all_eliminated'));
    if (sim.isGameOver) this.endRound();
  }

  private endRound(): void {
    const sim = this.sim;
    if (!sim) return;
    const memberOf = (p: PlayerState): Member | undefined => this.members.find((m) => m.ship === p.playerNumber);
    const standings = sim.players
      .map((p) => ({ p, m: memberOf(p) }))
      .filter((e): e is { p: PlayerState; m: Member } => e.m !== undefined)
      .map(({ p, m }) => ({ id: m.id, name: m.name, color: m.color, score: p.score, survived: p.lives > 0, ...(m.bot ? { bot: true } : {}) }))
      .sort((a, b) => Number(b.survived && this.mode === 'versus') - Number(a.survived && this.mode === 'versus') || b.score - a.score);
    const winner = standings[0] ?? null;
    // Co-op is one team: "winning" a round is a versus idea, and the list of wins would only invite arguments.
    if (winner && this.mode === 'versus') {
      const member = this.memberById(winner.id);
      if (member) member.wins++;
    }
    this.lastResult = {
      round: this.round,
      reason: this.endedBecause ?? sim.gameOverReason ?? 'all_eliminated',
      standings,
      winnerId: winner?.id ?? null,
    };
    this.phase = 'results';
    this.phaseTicks = this.timing.resultsTicks;
    this.dirty = true;
    this.note(`round ${this.round} over: ${this.lastResult.reason}, team score ${standings.reduce((sum, s) => sum + s.score, 0)}, ${Math.round(sim.time)} s`);
  }

  // --- what clients see -----------------------------------------------------------------------------------------------------

  info(): RoomInfo {
    const host = this.host;
    return {
      code: this.code,
      mode: this.mode,
      phase: this.phase,
      public: this.public,
      round: this.round,
      phaseTicks: Math.max(0, this.phaseTicks),
      maxPlayers: this.maxPlayers,
      lastResult: this.lastResult,
      inputPolicy: this.inputPolicy,
      members: this.members.map((m): MemberInfo => ({
        id: m.id,
        name: m.name,
        color: m.color,
        ship: m.ship,
        connected: m.connected,
        host: m === host,
        wins: m.wins,
        ...(m.bot ? { bot: true } : {}),
        ...(m.bot && m.profile ? { profile: m.profile } : {}),
      })),
    };
  }

  summary(): RoomSummary {
    return {
      code: this.code,
      mode: this.mode,
      phase: this.phase,
      players: this.members.length,
      maxPlayers: this.maxPlayers,
      host: this.host?.name ?? '',
    };
  }

  /** Sends the room's state to every connected member now (membership, phase, host, results). */
  broadcastInfo(): void {
    const room = this.info();
    const host = room.members.find((m) => m.host);
    if (host && host.id !== this.lastHostId) {
      if (this.lastHostId) this.note(`${host.name} is now the host`);
      this.lastHostId = host.id;
    }
    for (const m of this.members) m.link?.send({ t: 'room', room, you: m.id });
  }

  /** Marks the room state as changed: it goes out at the end of this tick. */
  touch(): void {
    this.dirty = true;
  }

  private broadcastSnapshot(): void {
    const sim = this.sim;
    if (!sim) return;
    const colorOf = new Map<number, number>();
    for (const m of this.members) if (m.ship !== null) colorOf.set(m.ship, m.color);
    const { ev: events, ...world } = this.encoder.encodeWorld(sim, (n) => colorOf.get(n) ?? 0, this.pendingEvents);
    this.pendingEvents = [];
    // The world is serialised once; only the header (ack, your own ship) differs per member. The events go last, apart, so a
    // member whose earlier snapshot was superseded can have that one's events added (outbound.ts).
    const shared = JSON.stringify(world).slice(1, -1);
    const eventsJson = JSON.stringify(events);
    for (const m of this.members) {
      if (!m.link) continue;
      const me = m.ship !== null ? (sim.playerByNumber(m.ship) ?? null) : null;
      const body = `{"t":"snap","tick":${this.tickCount},"round":${this.round},"ack":${m.ack},"idle":${m.starved},"me":${JSON.stringify(me)},${shared}`;
      if (m.link.snapshot) m.link.snapshot({ tick: this.tickCount, body, events, eventsJson });
      else m.link.send(snapshotFrame(body, eventsJson));
    }
  }
}

/**
 * Online spawn points: eight places on an ellipse around the middle of the field. A ship joins (and respawns) at the one farthest
 * from every asteroid, UFO, enemy shot and other ship, so a respawn never lands in the middle of the action if anywhere else is calmer.
 */
export const ONLINE_SPAWNS: readonly Vec2[] = Array.from({ length: 8 }, (_, i) => {
  const angle = (Math.PI * 2 * i) / 8 + Math.PI / 8;
  return { x: Math.round(SCREEN_WIDTH / 2 + Math.cos(angle) * SCREEN_WIDTH * 0.3), y: Math.round(SCREEN_HEIGHT / 2 + Math.sin(angle) * SCREEN_HEIGHT * 0.3) };
});

export function safestSpawn(player: PlayerState, sim: GameSim): Vec2 {
  const hazards: Array<{ position: Vec2; radius: number }> = [
    ...sim.asteroids.filter((a) => a.alive && !a.dying),
    ...sim.ufos.filter((u) => u.alive),
    ...sim.ufoShots.filter((s) => s.alive),
    ...sim.players.filter((p) => p !== player && p.lives > 0),
  ];
  let best = ONLINE_SPAWNS[0] as Vec2;
  let bestClearance = -Infinity;
  for (const spot of ONLINE_SPAWNS) {
    let clearance = Infinity;
    for (const h of hazards) {
      clearance = Math.min(clearance, Math.hypot(h.position.x - spot.x, h.position.y - spot.y) - h.radius - PLAYER_RADIUS);
    }
    // Strictly better only: ties keep the earlier spot, so the choice never depends on anything but the world.
    if (clearance > bestClearance) {
      best = spot;
      bestClearance = clearance;
    }
  }
  return { x: best.x, y: best.y };
}
