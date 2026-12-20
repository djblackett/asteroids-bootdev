/**
 * A headless multiplayer client that plays: the AI teammate (docs/multiplayer-bots.md). It is exactly as much of a client as the
 * browser is, and no more. It speaks the ordinary protocol over whatever carries its text frames (`send`, and `receive` for what
 * comes back): it says hello, joins the one room it was told to join, acknowledges the snapshots it is sent, and submits one
 * numbered input command per tick in batches, which the server validates, queues and applies like anyone's.
 *
 * It knows what a snapshot tells it. It does not import, and is never handed, the room, the simulation or the server; the only
 * things it could do to the game are the things a person could do by pressing keys. (A test reads this file's imports to keep it so.)
 *
 * Stepped by its host once per server tick (60 Hz), never by a clock or a timer of its own, so it runs the same under a test that
 * ticks by hand as under the real host.
 */
import { NO_INPUT, type PlayerInput } from '../../core/player';
import { INPUT_BATCH_TICKS, PROTOCOL_VERSION, SERVER_TICK_RATE, encodeInput, type ErrorCode, type InputTuple, type RoomInfo, type ServerMessage, type SnapshotMessage } from '../protocol';
import { decodeSnapshot } from '../snapshotCodec';
import { MotionTracker, createBrain, worldFrom, type Brain } from './brain';

export interface BotClientOptions {
  name: string;
  /** The room it joins: the only room it will ever name. */
  roomCode: string;
  seed: number;
  /** Writes one text frame towards the server. */
  send: (text: string) => void;
  /** Ticks between decisions (default 2: one per snapshot). Between decisions it holds its controls, as a person holds keys. */
  thinkEvery?: number;
  /** 0..1, how sharp it is (default 1). */
  skill?: number;
}

export type BotState = 'new' | 'joining' | 'seated' | 'gone';

/** What the bot has done, for the host's stats. */
export interface BotStats {
  snapshotsParsed: number;
  decisions: number;
  inputBatches: number;
  commands: number;
  acksAlone: number;
  pings: number;
}

/** A snapshot this stale (10 ticks beyond the 36 it takes the client to notice) is not flown by: the bot lets go of its controls. */
const STALE_TICKS = 36;
const PING_EVERY_TICKS = 2 * SERVER_TICK_RATE;
const ACK_EVERY_TICKS = 2;
const REFUSALS: readonly ErrorCode[] = ['room_full', 'room_not_found', 'bad_name', 'bad_version', 'server_full', 'not_in_room'];
const TICK_RE = /"tick":(\d+)/;

export class BotClient {
  state: BotState = 'new';
  id = '';
  token = '';
  room: RoomInfo | null = null;
  /** Why it stopped (it was removed, or refused, or the room closed); empty while it is playing. */
  goneBecause = '';
  readonly stats: BotStats = { snapshotsParsed: 0, decisions: 0, inputBatches: 0, commands: 0, acksAlone: 0, pings: 0 };
  lastError: ErrorCode | null = null;

  private readonly instance: string;
  private attempt = 0;
  private acks = false;
  private readonly brain: Brain;
  private readonly tracker = new MotionTracker();
  private readonly thinkEvery: number;
  private readonly inbox: string[] = [];
  private draining = false;
  /** The newest snapshot text, parsed only when the bot is about to decide. */
  private snapText = '';
  private newestTick = -1;
  private ackedTick = -1;
  private lastSnapAt = Number.NEGATIVE_INFINITY;
  private lastAckAt = Number.NEGATIVE_INFINITY;
  private lastRound = -1;
  private ticks = 0;
  private lastThink = Number.NEGATIVE_INFINITY;
  private thoughtAbout = -1;
  private command: PlayerInput = NO_INPUT;
  /** Whether the bot has a ship it may fly, as of its last decision. */
  private flying = false;
  private nextSeq = 0;
  private readonly outbox: InputTuple[] = [];

  constructor(private readonly options: BotClientOptions) {
    this.thinkEvery = Math.max(1, options.thinkEvery ?? 2);
    this.brain = createBrain(options.seed, options.skill ?? 1);
    // A stable per-bot instance id (the server uses it to order this bot's connection attempts).
    this.instance = (options.seed >>> 0).toString(16).padStart(8, '0') + (Math.imul(options.seed, 2654435761) >>> 0).toString(16).padStart(8, '0');
  }

  get name(): string {
    return this.options.name;
  }

  get done(): boolean {
    return this.state === 'gone';
  }

  /** Opens the conversation (a new connection, resuming the seat `token` held if it is given). */
  start(token?: string): void {
    if (this.done) return;
    this.attempt++;
    this.inbox.length = 0;
    this.outbox.length = 0;
    this.flying = false;
    this.command = NO_INPUT;
    this.snapText = '';
    this.newestTick = -1;
    this.ackedTick = -1;
    this.lastSnapAt = Number.NEGATIVE_INFINITY;
    this.options.send(
      JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: this.options.name, ...(token ? { token } : {}), k: this.instance, n: this.attempt }),
    );
  }

  /** One frame from the server. Cheap: a snapshot is only remembered here and read when the bot decides. */
  receive(text: string): void {
    if (this.done) return;
    if (text.startsWith('{"t":"snap"')) {
      this.snapText = text;
      const m = TICK_RE.exec(text);
      if (m) this.newestTick = Math.max(this.newestTick, Number(m[1]));
      this.lastSnapAt = this.ticks;
      return;
    }
    this.inbox.push(text);
    if (this.inbox.length > 256) this.inbox.shift();
  }

  /** Handles what has arrived (and anything that triggers). The host calls it after `start` so a hello goes through at once. */
  pump(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let guard = 0; this.inbox.length > 0 && guard < 100; guard++) this.handle(JSON.parse(this.inbox.shift() as string) as ServerMessage);
    } finally {
      this.draining = false;
    }
  }

  /** Once per server tick. */
  step(): void {
    this.ticks++;
    this.pump();
    if (this.done || this.state === 'new') return;
    if (this.ticks % PING_EVERY_TICKS === 0) {
      this.stats.pings++;
      this.options.send(JSON.stringify({ t: 'ping', c: this.ticks }));
    }
    if (this.state !== 'seated' || this.room?.phase !== 'playing') {
      this.flying = false;
      this.outbox.length = 0;
      return;
    }
    if (this.snapText && this.newestTick !== this.thoughtAbout && this.ticks - this.lastThink >= this.thinkEvery) this.think();
    // A person's client lets go of the controls when the server has gone quiet; so does this one.
    const live = this.flying && this.ticks - this.lastSnapAt <= STALE_TICKS;
    if (!live) {
      this.outbox.length = 0;
      this.ackAlone();
      return;
    }
    this.outbox.push(encodeInput(this.command));
    if (this.outbox.length >= INPUT_BATCH_TICKS) this.flush();
  }

  private think(): void {
    const parsed = JSON.parse(this.snapText) as SnapshotMessage;
    this.stats.snapshotsParsed++;
    this.thoughtAbout = this.newestTick;
    const dt = Math.min(0.25, (this.ticks - (Number.isFinite(this.lastThink) ? this.lastThink : this.ticks - this.thinkEvery)) / SERVER_TICK_RATE);
    this.lastThink = this.ticks;
    if (parsed.round !== this.lastRound) {
      this.lastRound = parsed.round;
      this.tracker.reset();
    }
    const world = worldFrom(decodeSnapshot(parsed), this.tracker, SERVER_TICK_RATE);
    this.flying = world !== null && !parsed.over;
    if (world) {
      this.stats.decisions++;
      this.command = this.brain(world, dt);
    } else {
      this.command = NO_INPUT;
    }
  }

  private flush(): void {
    const ack = this.acks && this.newestTick > this.ackedTick ? { a: this.newestTick } : {};
    this.options.send(JSON.stringify({ t: 'in', s: this.nextSeq, c: this.outbox, ...ack }));
    this.stats.inputBatches++;
    this.stats.commands += this.outbox.length;
    this.nextSeq += this.outbox.length;
    this.outbox.length = 0;
    if ('a' in ack) {
      this.ackedTick = this.newestTick;
      this.lastAckAt = this.ticks;
    }
  }

  /** A client with nothing to fly still acknowledges snapshots, so the server's pacing keeps seeing its link. */
  private ackAlone(): void {
    if (!this.acks || this.newestTick <= this.ackedTick || this.ticks - this.lastAckAt < ACK_EVERY_TICKS) return;
    this.options.send(JSON.stringify({ t: 'ack', a: this.newestTick }));
    this.stats.acksAlone++;
    this.ackedTick = this.newestTick;
    this.lastAckAt = this.ticks;
  }

  private gone(why: string): void {
    this.state = 'gone';
    this.goneBecause = why;
    this.inbox.length = 0;
    this.outbox.length = 0;
  }

  private handle(m: ServerMessage): void {
    switch (m.t) {
      case 'welcome':
        this.id = m.id;
        this.token = m.token;
        this.acks = m.acks === true;
        this.nextSeq = 0;
        this.outbox.length = 0;
        this.tracker.reset();
        if (m.resumed) this.state = 'seated';
        else {
          this.state = 'joining';
          this.options.send(JSON.stringify({ t: 'join', code: this.options.roomCode }));
        }
        break;
      case 'room':
        this.room = m.room;
        if (m.room.members.some((x) => x.id === this.id)) this.state = 'seated';
        break;
      case 'error':
        this.lastError = m.code;
        if (REFUSALS.includes(m.code) && this.state !== 'seated') this.gone(`refused: ${m.code}`);
        break;
      case 'left':
        this.room = null;
        this.gone(`left: ${m.reason}`);
        break;
      default:
        break;
    }
  }
}
