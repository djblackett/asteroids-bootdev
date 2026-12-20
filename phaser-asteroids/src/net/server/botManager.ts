/**
 * The AI teammates of one `GameServer` (docs/multiplayer-bots.md): who may have them, how they are connected, and how they go away.
 *
 * A bot is a `BotClient` (a headless client of the ordinary protocol) on an in-memory connection to the server it plays on. The
 * connection is a real `Session`: every frame the bot sends goes through `Session.receive`, so it is parsed, rate limited,
 * counted and dispatched like a browser's, and every frame the server sends it is the frame a browser would get. This manager only
 * does what a person's browser and the person do: it opens the connection, and (for the bot) reconnects when it drops. What a bot
 * may say on its connection is narrowed by the session (`Session.botRoom`): it may join the one room it was made for, and fly.
 *
 * Authorization, all of which is checked here before anything is created:
 *   - the server must offer bots (`bots.enabled`; the production host leaves it off: `MP_BOTS=1`);
 *   - only the host of the room may add or remove them (the `addbot` / `rmbot` messages);
 *   - only a private co-op room, so a bot never turns up in a list of public rooms or in a versus match;
 *   - at most `maxPerRoom` to a room, `maxTotal` on the server, and only into a free seat;
 *   - a simulated network is only for servers started with one (development).
 *
 * Resources: a bot costs one session, one seat, a few hundred bytes of state and the CPU of one decision per snapshot. It lives
 * only as long as its room has a person in it (the room closing, the last person leaving or timing out, or the host removing it
 * ends it); one that loses its connection tries to resume for `RESUME_FOR_TICKS` and is then let go.
 */
import { SERVER_TICK_RATE, type ErrorCode } from '../protocol';
import { BotClient } from '../bots/botClient';
import type { GameServer, Session, Transport } from './gameServer';
import type { Member, Room } from './room';
import { TickClock } from './tickClock';

/** One direction of a simulated link (the lab's `Shaper` is one). Items come out in order, after the link's delay. */
export interface Pipe {
  push(bytes: number, deliver: () => void, droppable?: boolean): void;
  clear(): void;
  readonly queuedBytes: number;
}

export interface BotLink {
  up: Pipe;
  down: Pipe;
}

/** A development-only source of simulated network conditions for individual bots (the lab's presets). */
export interface BotNetwork {
  /** The names a host may ask for (`addbot`'s `profile`). */
  profiles: readonly string[];
  /** The link for one bot, driven by `clock` (server time). Null for a clean link. */
  link(profile: string, clock: TickClock, seed: number): BotLink | null;
}

export interface BotOptions {
  /** Whether hosts may add bots at all. Off by default; the production host turns it on only with `MP_BOTS=1`. */
  enabled: boolean;
  maxPerRoom: number;
  maxTotal: number;
  /** Development only: simulated links for bots, by profile name. */
  network?: BotNetwork | null;
  /** Ticks between a bot's decisions (default 2). */
  thinkEvery?: number;
}

export const DEFAULT_BOT_OPTIONS: BotOptions = { enabled: false, maxPerRoom: 3, maxTotal: 12 };

/** A bot that cannot get its seat back after this long is let go (the room's grace for a dropped seat is shorter anyway). */
export const RESUME_FOR_TICKS = 30 * SERVER_TICK_RATE;
/** Host actions on bots are spaced at least this far apart per room, so adding and removing cannot be made into churn. */
export const OP_SPACING_TICKS = 20;
const RECONNECT_AFTER_TICKS = [15, 30, 60];
const BOT_NAMES = ['Nova', 'Bolt', 'Rivet', 'Comet', 'Sprocket', 'Orbit', 'Pixel', 'Ziggy', 'Echo', 'Flux'] as const;

interface Handle {
  readonly room: Room;
  readonly name: string;
  readonly seed: number;
  readonly client: BotClient;
  readonly profile: string | undefined;
  readonly link: BotLink | null;
  session: Session | null;
  /** Server tick at which the connection was lost, or null while connected. */
  lostAt: number | null;
  retries: number;
  retryAt: number;
  disposed: boolean;
}

export interface BotStatsView {
  active: number;
  added: number;
  removed: number;
  reconnects: number;
  /** Time spent stepping bots (decisions, parsing, sending), summed, and the ticks and bot-ticks it covers. */
  cpuMs: number;
  ticks: number;
  botTicks: number;
}

const hashOf = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
};

export class BotManager {
  readonly clock = new TickClock();
  private readonly handles = new Set<Handle>();
  private readonly lastOp = new Map<string, number>();
  private counter = 0;
  private readonly counters = { added: 0, removed: 0, reconnects: 0, cpuMs: 0, ticks: 0, botTicks: 0 };

  constructor(
    private readonly server: GameServer,
    readonly options: BotOptions,
  ) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  get count(): number {
    return this.handles.size;
  }

  countIn(room: Room): number {
    let n = 0;
    for (const h of this.handles) if (h.room === room) n++;
    return n;
  }

  stats(): BotStatsView {
    return { active: this.handles.size, ...this.counters, cpuMs: Math.round(this.counters.cpuMs * 100) / 100 };
  }

  /** The bots settings a welcome tells clients about; undefined when this server has none. */
  advert(): { max: number; profiles?: string[] } | undefined {
    if (!this.options.enabled) return undefined;
    const profiles = this.options.network?.profiles;
    return { max: this.options.maxPerRoom, ...(profiles?.length ? { profiles: [...profiles] } : {}) };
  }

  // --- host actions -----------------------------------------------------------------------------------------------------------

  /** `addbot`: the host of `room` asks for a bot. Answers with the error to send back, or null when it is under way. */
  add(session: Session, room: Room, profile: string | undefined): { code: ErrorCode; msg: string } | null {
    const refuse = (code: ErrorCode, msg: string): { code: ErrorCode; msg: string } => ({ code, msg });
    if (!this.options.enabled) return refuse('bots_disabled', 'This server does not offer bots.');
    if (room.public) return refuse('bots_refused', 'Bots can only join private rooms.');
    if (room.mode !== 'coop') return refuse('bots_refused', 'Bots only play co-op.');
    if (this.opTooSoon(room)) return refuse('rate_limited', 'Slow down.');
    // Seats count bots still on their way in, so two quick requests cannot oversubscribe the room.
    const mine = this.countIn(room);
    if (mine >= this.options.maxPerRoom) return refuse('bots_refused', `A room can have at most ${this.options.maxPerRoom} bots.`);
    const seated = room.members.length + [...this.handles].filter((h) => h.room === room && !room.memberById(h.client.id)).length;
    if (seated >= room.maxPlayers) return refuse('room_full', `Room ${room.code} is full.`);
    if (this.handles.size >= this.options.maxTotal) return refuse('bots_refused', 'This server is running as many bots as it allows.');
    let link: BotLink | null = null;
    if (profile !== undefined) {
      const network = this.options.network;
      if (!network) return refuse('bots_refused', 'Simulated networks for bots are only for development servers.');
      if (!network.profiles.includes(profile)) return refuse('bots_refused', `Unknown network profile "${profile}".`);
    }

    const used = new Set(room.members.map((m) => m.name));
    const base = BOT_NAMES.find((n) => !used.has(`BOT ${n}`));
    const name = base ? `BOT ${base}` : `BOT ${this.counter + 1}`;
    const seed = (hashOf(room.code) + Math.imul(++this.counter, 7919) + (this.server.options.seed ?? 0)) >>> 0;
    if (profile !== undefined && this.options.network) link = this.options.network.link(profile, this.clock, seed);
    const handle: Handle = {
      room,
      name,
      seed,
      profile,
      link,
      session: null,
      lostAt: null,
      retries: 0,
      retryAt: 0,
      disposed: false,
      client: new BotClient({
        name,
        roomCode: room.code,
        seed,
        thinkEvery: this.options.thinkEvery ?? 2,
        send: (text) => this.up(handle, text),
      }),
    };
    this.handles.add(handle);
    this.lastOp.set(room.code, this.server.tickCount);
    if (!this.open(handle)) {
      this.handles.delete(handle);
      return refuse('server_full', 'The server cannot take another connection right now.');
    }
    this.counters.added++;
    // Without a simulated link the bot is seated by now; if the room turned it away (it filled up), say so.
    if (handle.client.done) {
      const why = handle.client.goneBecause;
      this.dispose(handle);
      this.counters.added--;
      return refuse('bots_refused', `The bot could not join (${why}).`);
    }
    this.server.log(`room ${room.code}: bot ${name} added by ${session.name}${profile ? ` (${profile})` : ''}`);
    return null;
  }

  /** `rmbot`: the host sends a bot away. */
  remove(room: Room, member: Member): { code: ErrorCode; msg: string } | null {
    if (!member.bot) return { code: 'bots_refused', msg: 'That is not a bot.' };
    if (this.opTooSoon(room)) return { code: 'rate_limited', msg: 'Slow down.' };
    const handle = [...this.handles].find((h) => h.room === room && h.client.id === member.id);
    this.lastOp.set(room.code, this.server.tickCount);
    if (!handle) {
      // A seat marked as a bot with nothing behind it (cannot happen unless something went wrong): take it out anyway.
      this.server.evict(room, member, null);
      return null;
    }
    this.dispose(handle);
    this.counters.removed++;
    return null;
  }

  private opTooSoon(room: Room): boolean {
    const last = this.lastOp.get(room.code);
    return last !== undefined && this.server.tickCount - last < OP_SPACING_TICKS;
  }

  // --- the room ends ----------------------------------------------------------------------------------------------------------

  /** The room is closing: every bot in it goes (the room object is discarded, so only the connections need ending). */
  removeRoom(room: Room): void {
    for (const handle of [...this.handles]) if (handle.room === room) this.dispose(handle, false);
    this.lastOp.delete(room.code);
  }

  // --- the clock --------------------------------------------------------------------------------------------------------------

  /** Once per server tick, after the rooms. */
  tick(): void {
    if (this.handles.size === 0) {
      if (this.clock.pending > 0) this.clock.advance();
      return;
    }
    this.clock.advance();
    const began = performance.now();
    let stepped = 0;
    for (const handle of [...this.handles]) {
      if (handle.disposed) continue;
      const { room, client, session } = handle;
      if (this.server.rooms.get(room.code) !== room) {
        this.dispose(handle, false);
        continue;
      }
      if (client.done) {
        this.dispose(handle);
        continue;
      }
      if (handle.lostAt === null && session && !session.open) {
        handle.lostAt = this.server.tickCount;
        handle.retries = 0;
        handle.retryAt = this.server.tickCount + (RECONNECT_AFTER_TICKS[0] as number);
        this.server.log(`room ${room.code}: bot ${handle.name} lost its connection`);
      }
      if (handle.lostAt !== null) {
        this.reconnect(handle);
        continue;
      }
      client.step();
      stepped++;
    }
    this.counters.cpuMs += performance.now() - began;
    this.counters.ticks++;
    this.counters.botTicks += stepped;
  }

  /** A bot that lost its connection comes back the way a browser does: a new connection, resuming its seat with its token. */
  private reconnect(handle: Handle): void {
    const lostAt = handle.lostAt as number;
    // The room let the seat go (its grace ran out) or the wait is over: the bot is done.
    if (!handle.room.memberById(handle.client.id) || this.server.tickCount - lostAt > RESUME_FOR_TICKS) {
      this.dispose(handle);
      return;
    }
    if (this.server.tickCount < handle.retryAt) return;
    handle.retries++;
    handle.retryAt = this.server.tickCount + (RECONNECT_AFTER_TICKS[Math.min(handle.retries, RECONNECT_AFTER_TICKS.length - 1)] as number);
    handle.link?.up.clear();
    handle.link?.down.clear();
    if (this.open(handle, handle.client.token)) {
      this.counters.reconnects++;
      if (!handle.client.done && handle.session?.open) handle.lostAt = null;
    }
  }

  // --- connections ------------------------------------------------------------------------------------------------------------

  /** Opens the bot's connection (new, or resuming `token`'s seat) and lets its hello (and join) through. */
  private open(handle: Handle, token?: string): boolean {
    let session: Session | null = null;
    const transport: Transport = {
      send: (text) => this.down(handle, text, session),
      ...(handle.link ? { buffered: () => handle.link?.down.queuedBytes ?? 0 } : {}),
      close: () => undefined,
    };
    session = this.server.connect(transport, 'bot');
    if (!session) return false;
    session.botRoom = handle.room.code;
    if (handle.profile !== undefined) session.botProfile = handle.profile;
    handle.session = session;
    handle.client.start(token);
    handle.client.pump();
    return true;
  }

  /** Server to bot, through the simulated link if there is one. A frame for a connection that has been replaced goes nowhere. */
  private down(handle: Handle, text: string, session: Session | null): void {
    if (handle.disposed || handle.session !== session) return;
    if (!handle.link) {
      handle.client.receive(text);
      return;
    }
    handle.link.down.push(text.length, () => {
      if (!handle.disposed && handle.session === session) handle.client.receive(text);
    }, text.startsWith('{"t":"snap"'));
  }

  /** Bot to server. */
  private up(handle: Handle, text: string): void {
    const session = handle.session;
    if (!session || handle.disposed) return;
    if (!handle.link) {
      session.receive(text);
      return;
    }
    handle.link.up.push(text.length, () => {
      if (!handle.disposed && handle.session === session && session.open) session.receive(text);
    }, text.startsWith('{"t":"in"') || text.startsWith('{"t":"ack"'));
  }

  /** Ends a bot: its seat (unless the room is going), its connection, and everything held for it. */
  private dispose(handle: Handle, unseat = true): void {
    if (handle.disposed) return;
    handle.disposed = true;
    this.handles.delete(handle);
    handle.link?.up.clear();
    handle.link?.down.clear();
    const { room, session } = handle;
    const member = room.memberById(handle.client.id);
    if (unseat && member && this.server.rooms.get(room.code) === room) this.server.evict(room, member, session);
    else if (session?.open) {
      session.room = null;
      session.member = null;
      session.close(1000, 'bot removed');
    }
    this.server.log(`room ${room.code}: bot ${handle.name} removed`);
  }
}
