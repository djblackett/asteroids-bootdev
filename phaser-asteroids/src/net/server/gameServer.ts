import { sanitizeNickname } from '../../ranked/nickname';
import {
  MAX_PLAYERS_PER_ROOM,
  PROTOCOL_VERSION,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  SERVER_TICK_RATE,
  SNAPSHOT_EVERY_TICKS,
  parseClientMessage,
  type ClientMessage,
  type InputPolicy,
  type ErrorCode,
  type RoomMode,
  type ServerMessage,
} from '../protocol';
import { BotManager, DEFAULT_BOT_OPTIONS, type BotOptions } from './botManager';
import { DEFAULT_LAG_COMPENSATION, type LagCompensation } from './compensation';
import { DEFAULT_OUTBOUND_POLICY, MAX_BUFFERED_BYTES, Outbound, type OutboundPolicy, type SnapshotOffer } from './outbound';
import { Room, type Claim, type Member, type RoomTiming } from './room';

/** The server's view of one connection, whatever carries it (a WebSocket in production, an in-memory pipe in tests). */
export interface Transport {
  /** `compress: false`: never through the compression context (a frame that carries a secret). */
  send(text: string, options?: { compress?: boolean }): void;
  /** Bytes written but not yet handed to the operating system (a WebSocket's `bufferedAmount`). Absent: always 0. */
  buffered?(): number;
  /** Closes the connection; the transport then calls `Session.closed()`. */
  close(code: number, reason: string): void;
}

/** WebSocket close codes used by the server. */
export const CLOSE_POLICY = 1008;
export const CLOSE_TOO_BIG = 1009;
export const CLOSE_HANDSHAKE_TIMEOUT = 4000;
export const CLOSE_IDLE = 4001;
export const CLOSE_REPLACED = 4002;
/** Over the rate limit. Its own code, apart from `CLOSE_POLICY`, because a client may sensibly come back from this one. */
export const CLOSE_RATE_LIMITED = 4003;
export const CLOSE_SHUTDOWN = 1001;
/** The client stopped reading: over a megabyte waits for it. It may resume on a new connection (which starts with no backlog). */
export const CLOSE_CONGESTED = 4005;

export interface ServerOptions {
  maxRooms: number;
  maxSessions: number;
  /** A connection must say hello within this many ticks. */
  handshakeTicks: number;
  /** A connection that sends nothing for this long is closed (clients ping every 2 s even when idle). */
  idleTicks: number;
  /** Token bucket per connection: burst size, and messages per second it refills at. Normal play is ~32 messages/s. */
  rateBurst: number;
  ratePerSecond: number;
  /** The most messages a silent connection may be allowed to deliver at once on top of the burst (see `Session.receive`). */
  maxBacklog: number;
  /** Milliseconds, for measuring how long a connection was silent. Default: server ticks. A real host passes a real clock. */
  clock?: () => number;
  /** Rate-limit hits and invalid messages a connection may accumulate (they decay by one per second) before it is closed. */
  maxStrikes: number;
  timing: Partial<RoomTiming>;
  /** Seeds round simulations (tests only). */
  seed?: number;
  /** How rooms handle late commands (default `catchup`; see `InputPolicy`). */
  inputPolicy?: InputPolicy;
  /** Ship-versus-ship lag compensation in versus rooms (default `DEFAULT_LAG_COMPENSATION`; null for none; see compensation.ts). */
  lagCompensation?: LagCompensation | null;
  /** How each connection is sent to (default `fresh`; see outbound.ts). Applies to connections opened from then on. */
  outbound?: OutboundPolicy;
  /** Source of randomness for room codes and identities. Default: `crypto.getRandomValues`. */
  randomBytes?: (n: number) => Uint8Array;
  /** Players per room (default `MAX_PLAYERS_PER_ROOM`; the four-player beta runs with 4). */
  maxPlayers: number;
  /**
   * Whether versus rooms can be made (feature flag; default on here, off in the production host: `MP_VERSUS=1` turns it on).
   * Off: `create` and `mode` refuse versus, and the welcome offers co-op only.
   */
  allowVersus: boolean;
  /** AI teammates (docs/multiplayer-bots.md). Off unless a host turns them on: `MP_BOTS=1` in the production host. */
  bots: BotOptions;
  log?: (line: string) => void;
}

/** What the constructor takes: every setting optional, `bots` and `timing` by their own fields. */
export type ServerOptionsInput = Partial<Omit<ServerOptions, 'bots'>> & { bots?: Partial<BotOptions> };

export const DEFAULT_SERVER_OPTIONS: ServerOptions = {
  maxRooms: 200,
  maxSessions: 1000,
  handshakeTicks: 5 * SERVER_TICK_RATE,
  idleTicks: 20 * SERVER_TICK_RATE,
  rateBurst: 90,
  ratePerSecond: 60,
  maxBacklog: 720,
  maxStrikes: 30,
  timing: {},
  maxPlayers: MAX_PLAYERS_PER_ROOM,
  allowVersus: true,
  bots: DEFAULT_BOT_OPTIONS,
};

/** How long after a silence its backlog may still be arriving (TCP restarts slowly after a stall). */
const BACKLOG_WINDOW_MS = 5000;
/** The only traffic a stall piles up: input batches and pings, which are small. Nothing else is ever given extra room. */
const BACKLOG_FRAME = /^\{"t":"(?:in|ping|ack)"/;
const BACKLOG_FRAME_BYTES = 512;

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * One connected client. It has an identity once it has said hello, and at most one seat (`member`) in one room at a time.
 * Every frame it sends goes through `receive`, which parses, rate-limits and dispatches it; nothing a client sends can touch the
 * world except as one input command for its own ship.
 */
export class Session {
  name = '';
  /** Secret: proves a later connection may take over this seat. Never sent to anyone but its owner. */
  token = '';
  /** Public id of the person on this connection (their member id in any room). */
  id = '';
  room: Room | null = null;
  member: Member | null = null;
  open = true;
  private greeted = false;
  private readonly openedAt: number;
  lastHeard: number;
  private lastHeardMs: number;
  private tokens: number;
  private backlog = 0;
  private backlogUntilMs = 0;
  /** Which connection attempt of which client instance this is, if it said. */
  claim: Claim | null = null;
  /**
   * Set only by the bot manager, for an AI teammate's connection: the one room this connection may join. Such a connection may
   * say hello, join that room, play and leave; nothing else (it cannot create or list rooms, add bots, or join another room).
   */
  botRoom: string | null = null;
  /** A bot's simulated network profile (development servers only), shown in the lobby. */
  botProfile: string | undefined;
  strikes = 0;
  private errorsSent = 0;
  /** Everything sent to this client goes through here: reliable messages at once, snapshots when the path can take them. */
  readonly outbound: Outbound;

  constructor(
    private readonly server: GameServer,
    readonly transport: Transport,
    readonly remote: string,
  ) {
    this.openedAt = server.tickCount;
    this.lastHeard = server.tickCount;
    this.lastHeardMs = server.now();
    this.tokens = server.options.rateBurst;
    this.outbound = new Outbound(server.options.outbound ?? DEFAULT_OUTBOUND_POLICY, transport, () => server.now());
  }

  get greetedYet(): boolean {
    return this.greeted;
  }

  /** A message that must arrive. `secret`: it carries the resume token, so it stays out of the compression context. */
  send(message: ServerMessage | string, secret = false): void {
    if (!this.open) return;
    this.outbound.reliable(typeof message === 'string' ? message : JSON.stringify(message), secret ? { compress: false } : undefined);
    this.checkBacklog();
  }

  /** This tick's snapshot (the room calls it). Under `fresh` it may wait, or be superseded by the next. */
  snapshot(offer: SnapshotOffer): void {
    if (!this.open) return;
    this.outbound.offer(offer, this.server.tickCount);
    this.checkBacklog();
  }

  /** Once per server tick, after the rooms: a snapshot that had to wait goes if it may now. */
  flush(): void {
    if (this.open) this.outbound.flush(this.server.tickCount);
  }

  /**
   * Under `fresh`, a client that has stopped reading costs at most one waiting snapshot, but reliable messages still pile up
   * (in user space, where the transport says how much): past a megabyte the connection is closed. The client resumes on a new
   * connection, which starts with nothing queued. `legacy` never gave up, and still does not.
   */
  private checkBacklog(): void {
    if (this.outbound.policy === 'fresh' && (this.transport.buffered?.() ?? 0) > MAX_BUFFERED_BYTES) {
      this.server.log(`closing ${this.remote}: not reading (${this.transport.buffered?.()} bytes waiting)`);
      this.close(CLOSE_CONGESTED, 'not reading');
    }
  }

  /** One text frame from the client. */
  receive(text: string): void {
    if (!this.open) return;
    this.lastHeard = this.server.tickCount;
    this.measureSilence();
    const fromBacklog = this.backlog >= 1 && text.length <= BACKLOG_FRAME_BYTES && BACKLOG_FRAME.test(text);
    if (fromBacklog) this.backlog -= 1;
    else if (this.tokens >= 1) this.tokens -= 1;
    else {
      this.strike('rate_limited', 'Too many messages.');
      return;
    }
    const parsed = parseClientMessage(text);
    if (!parsed.ok) {
      this.strike('bad_message', parsed.error);
      return;
    }
    // The prefix is only a cheap filter: a repeated key can make a frame something else.
    if (fromBacklog && parsed.value.t !== 'in' && parsed.value.t !== 'ping' && parsed.value.t !== 'ack') {
      this.strike('rate_limited', 'Too many messages.');
      return;
    }
    this.server.dispatch(this, parsed.value);
  }

  /**
   * A stalled link delivers everything it held at once, which is not a flood. A connection that was silent for T seconds may
   * therefore deliver what the rate limit would have let through over T, so the long-run rate a client can achieve is unchanged.
   */
  private measureSilence(): void {
    const { rateBurst, ratePerSecond, maxBacklog } = this.server.options;
    const now = this.server.now();
    const silentFor = (now - this.lastHeardMs) / 1000;
    this.lastHeardMs = now;
    if (now >= this.backlogUntilMs) this.backlog = 0;
    // The burst bucket refills over the same silence, so only what exceeds it is added.
    const earned = silentFor * ratePerSecond - rateBurst;
    if (earned < 1) return;
    this.backlog = Math.min(maxBacklog, this.backlog + earned);
    this.backlogUntilMs = now + BACKLOG_WINDOW_MS;
  }

  /** The transport has closed (either side). */
  closed(): void {
    if (!this.open) return;
    this.open = false;
    this.server.sessionClosed(this);
  }

  close(code: number, reason: string): void {
    if (!this.open) return;
    this.transport.close(code, reason);
    this.closed();
  }

  /** A message that was refused. Replies only to the first few, so a flood cannot make the server flood back. */
  strike(code: ErrorCode, msg: string): void {
    this.strikes++;
    if (this.strikes > this.server.options.maxStrikes) {
      this.server.log(`closing ${this.remote}: too many strikes (${code}: ${msg})`);
      if (code === 'rate_limited') this.close(CLOSE_RATE_LIMITED, 'rate limited');
      else this.close(CLOSE_POLICY, 'protocol violations');
      return;
    }
    this.error(code, msg);
  }

  error(code: ErrorCode, msg: string): void {
    if (this.errorsSent++ < 20) this.send({ t: 'error', code, msg });
  }

  greet(): void {
    this.greeted = true;
  }

  /** Once per tick: refill the rate bucket, let strikes decay, enforce the handshake and idle timeouts. */
  tick(now: number): void {
    const o = this.server.options;
    this.tokens = Math.min(o.rateBurst, this.tokens + o.ratePerSecond / SERVER_TICK_RATE);
    if ((now - this.openedAt) % SERVER_TICK_RATE === 0) {
      this.strikes = Math.max(0, this.strikes - 1);
      this.errorsSent = Math.max(0, this.errorsSent - 1);
    }
    if (!this.greeted && now - this.openedAt >= o.handshakeTicks) this.close(CLOSE_HANDSHAKE_TIMEOUT, 'no hello');
    else if (now - this.lastHeard >= o.idleTicks) this.close(CLOSE_IDLE, 'idle');
  }
}

/**
 * The authoritative multiplayer server, minus the network: rooms, sessions and the rules for moving between them. A host (see
 * multiplayer/server.ts) feeds it connections and calls `tick()` 60 times a second; tests call `tick()` themselves.
 */
export class GameServer {
  readonly options: ServerOptions;
  tickCount = 0;
  readonly rooms = new Map<string, Room>();
  readonly sessions = new Set<Session>();
  private readonly byToken = new Map<string, { room: Room; member: Member }>();
  /** The AI teammates this server runs. */
  readonly bots: BotManager;

  constructor(options: ServerOptionsInput = {}) {
    this.options = {
      ...DEFAULT_SERVER_OPTIONS,
      ...options,
      timing: { ...DEFAULT_SERVER_OPTIONS.timing, ...options.timing },
      bots: { ...DEFAULT_SERVER_OPTIONS.bots, ...options.bots },
    };
    this.bots = new BotManager(this, this.options.bots);
  }

  log(line: string): void {
    this.options.log?.(line);
  }

  /** Milliseconds on the clock that measures silences. */
  now(): number {
    return this.options.clock?.() ?? (this.tickCount * 1000) / SERVER_TICK_RATE;
  }

  /** A new connection. Returns null (and closes it) when the server is full. */
  connect(transport: Transport, remote = 'unknown'): Session | null {
    if (this.sessions.size >= this.options.maxSessions) {
      transport.send(JSON.stringify({ t: 'error', code: 'server_full', msg: 'The server is full. Try again soon.' } satisfies ServerMessage));
      transport.close(CLOSE_POLICY, 'server full');
      return null;
    }
    const session = new Session(this, transport, remote);
    this.sessions.add(session);
    return session;
  }

  /** Advances every room and every connection by one tick (1/60 s). */
  tick(): void {
    this.tickCount++;
    for (const session of [...this.sessions]) session.tick(this.tickCount);
    for (const room of [...this.rooms.values()]) {
      // A fault in one room must not take the process, and every other room, down with it.
      try {
        room.tick();
      } catch (err) {
        this.failRoom(room, err);
        continue;
      }
      // A room with nobody in it, or only bots (whose people are gone), is over; its bots go with it.
      if (room.empty || room.humans === 0) this.closeRoom(room);
    }
    // Bots play after the rooms have stepped: each reads the snapshot it was just sent and its commands are queued for the next tick.
    this.bots.tick();
    // Snapshots that could not go when they were made (outbound.ts) go now if they may.
    for (const session of this.sessions) session.flush();
  }

  /** Rooms closed because their tick threw (a bug): their members are told and sent home; everything else carries on. */
  roomFaults = 0;

  private failRoom(room: Room, err: unknown): void {
    this.roomFaults++;
    this.log(`room ${room.code} failed and was closed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    for (const member of [...room.members]) {
      const session = [...this.sessions].find((s) => s.member === member);
      if (session) {
        session.send({ t: 'error', code: 'server_error', msg: 'Something went wrong in this room. It was closed; you can make a new one.' });
        session.send({ t: 'left', reason: 'closed' });
        session.room = null;
        session.member = null;
      }
      member.link = null;
    }
    this.closeRoom(room);
  }

  /** Closes every connection (server shutdown). */
  shutdown(): void {
    for (const session of [...this.sessions]) session.close(CLOSE_SHUTDOWN, 'server shutting down');
  }

  stats(): { rooms: number; sessions: number; players: number; bots: number; playing: number; roomFaults: number } {
    let players = 0;
    let bots = 0;
    let playing = 0;
    for (const room of this.rooms.values()) {
      players += room.humans;
      bots += room.bots;
      if (room.phase === 'playing') playing++;
    }
    return { rooms: this.rooms.size, sessions: this.sessions.size, players, bots, playing, roomFaults: this.roomFaults };
  }

  /** The room modes this server lets anyone make. */
  get modes(): RoomMode[] {
    return this.options.allowVersus ? ['coop', 'versus'] : ['coop'];
  }

  // --- messages -------------------------------------------------------------------------------------------------------------

  dispatch(session: Session, message: ClientMessage): void {
    if (message.t === 'hello') return this.hello(session, message);
    if (!session.greetedYet) return session.strike('bad_message', 'Say hello first.');
    if (session.botRoom !== null && !this.botMayDo(session, message)) {
      return session.strike('bad_message', 'A bot may not do that.');
    }
    switch (message.t) {
      case 'ping':
        return session.send({ t: 'pong', c: message.c, tick: session.room?.tickCount ?? this.tickCount });
      case 'list':
        return session.send({
          t: 'rooms',
          rooms: [...this.rooms.values()].filter((r) => r.public && !r.full).map((r) => r.summary()),
        });
      case 'create':
        return this.create(session, message.mode, message.public);
      case 'join':
        return this.join(session, message.code);
      case 'leave':
        return this.leave(session);
      case 'start':
      case 'mode': {
        const { room, member } = session;
        if (!room || !member) return session.error('not_in_room', 'You are not in a room.');
        if (!room.isHost(member)) return session.error('not_host', 'Only the host can do that.');
        if (message.t === 'mode' && !this.modes.includes(message.mode)) return session.error('mode_disabled', 'That game mode is not available on this server.');
        if (message.t === 'mode' && message.mode !== 'coop' && room.bots > 0) return session.error('bots_refused', 'Send the bots away first: they only play co-op.');
        const ok = message.t === 'start' ? room.start() : room.setMode(message.mode);
        if (!ok) session.error('wrong_phase', 'Not now: a round is in progress.');
        return;
      }
      case 'in': {
        // Inputs that arrive just after leaving a room are normal (they were in flight); they are dropped quietly.
        if (!session.room || !session.member) return;
        if (message.a !== undefined) session.outbound.ack(message.a);
        if (session.room.receiveInput(session.member, message.s, message.c, message.v) === 'violation') {
          session.strike('bad_message', 'Input sequence out of range.');
        }
        return;
      }
      case 'ack':
        return session.outbound.ack(message.a);
      case 'addbot':
      case 'rmbot': {
        const { room, member } = session;
        if (!room || !member) return session.error('not_in_room', 'You are not in a room.');
        if (!room.isHost(member)) return session.error('not_host', 'Only the host can do that.');
        let refused: { code: ErrorCode; msg: string } | null;
        if (message.t === 'addbot') refused = this.bots.add(session, room, message.profile);
        else {
          const target = room.memberById(message.id);
          refused = target ? this.bots.remove(room, target) : { code: 'bots_refused', msg: 'There is no such bot.' };
        }
        if (refused) session.error(refused.code, refused.msg);
        return;
      }
    }
  }

  /** What a bot's connection may say: hello, then join the room it was made for, play, and leave. Everything else is refused. */
  private botMayDo(session: Session, message: ClientMessage): boolean {
    switch (message.t) {
      case 'join':
        return message.code === session.botRoom;
      case 'in':
      case 'ack':
      case 'ping':
      case 'leave':
        return true;
      default:
        return false;
    }
  }

  private hello(session: Session, message: Extract<ClientMessage, { t: 'hello' }>): void {
    if (session.greetedYet) return session.strike('bad_message', 'Already said hello.');
    if (message.v !== PROTOCOL_VERSION) {
      session.error('bad_version', `This server speaks protocol ${PROTOCOL_VERSION}. Reload the page.`);
      return session.close(CLOSE_POLICY, 'protocol version');
    }
    const name = sanitizeNickname(message.name);
    if (!name.ok) return session.error('bad_name', name.message);

    // Resuming: the seat this token holds, if it still exists. A live connection on the seat is replaced (the same person, a
    // reloaded tab); the old one is told and closed.
    const seat = message.token ? this.liveSeat(message.token) : undefined;
    const claim: Claim | null = message.k !== undefined && message.n !== undefined ? { k: message.k, n: message.n } : null;
    if (seat && message.token) {
      // An attempt the client has already given up on, delivered after a newer one: it must not take the seat back.
      const held = seat.member.claim;
      if (claim && held && claim.k === held.k && claim.n < held.n) return session.close(CLOSE_REPLACED, 'superseded');
      const old = [...this.sessions].find((s) => s !== session && s.member === seat.member);
      if (old) {
        old.member = null;
        old.room = null;
        old.close(CLOSE_REPLACED, 'resumed elsewhere');
      }
      session.greet();
      session.name = seat.member.name;
      session.token = message.token;
      session.id = seat.member.id;
      session.room = seat.room;
      session.member = seat.member;
      session.claim = claim;
      seat.member.claim = claim;
      seat.room.reconnect(seat.member, session);
      session.send(this.welcome(session, true), true);
      seat.room.broadcastInfo();
      this.log(`${session.remote} resumed ${seat.member.name} in ${seat.room.code}`);
      return;
    }

    session.greet();
    session.claim = claim;
    session.name = name.value;
    session.token = toHex(this.random(16));
    session.id = toHex(this.random(6));
    session.send(this.welcome(session, false), true);
    if (message.token) session.error('resume_failed', 'That seat is gone; you are starting fresh.');
  }

  private welcome(session: Session, resumed: boolean): ServerMessage {
    return {
      t: 'welcome',
      v: PROTOCOL_VERSION,
      id: session.id,
      token: session.token,
      name: session.name,
      tickRate: SERVER_TICK_RATE,
      snapshotEvery: SNAPSHOT_EVERY_TICKS,
      resumed,
      modes: this.modes,
      ...(this.bots.advert() && session.botRoom === null ? { bots: this.bots.advert() } : {}),
      ...(session.outbound.policy === 'fresh' ? { acks: true } : {}),
    };
  }

  private create(session: Session, mode: Room['mode'], isPublic: boolean): void {
    if (session.room) return session.error('already_in_room', 'Leave your room first.');
    if (!this.modes.includes(mode)) return session.error('mode_disabled', 'That game mode is not available on this server.');
    if (this.rooms.size >= this.options.maxRooms) return session.error('server_full', 'No more rooms can be opened right now.');
    let code = '';
    do {
      code = Array.from(this.random(ROOM_CODE_LENGTH), (b) => ROOM_CODE_ALPHABET[b % ROOM_CODE_ALPHABET.length]).join('');
    } while (this.rooms.has(code));
    const room = new Room({
      code,
      mode,
      public: isPublic,
      maxPlayers: this.options.maxPlayers,
      log: (line) => this.log(line),
      timing: this.options.timing,
      ...(this.options.inputPolicy ? { inputPolicy: this.options.inputPolicy } : {}),
      lagCompensation: this.options.lagCompensation === undefined ? DEFAULT_LAG_COMPENSATION : this.options.lagCompensation,
      ...(this.options.seed !== undefined ? { seed: this.options.seed } : {}),
    });
    this.rooms.set(code, room);
    this.log(`${session.name} opened ${code} (${mode}${isPublic ? ', public' : ''})`);
    this.seat(session, room);
  }

  private join(session: Session, code: string): void {
    if (session.room) return session.error('already_in_room', 'Leave your room first.');
    const room = this.rooms.get(code);
    // A wrong code counts as a strike (they fade one a second): a few typos cost nothing, but guessing codes to find somebody's
    // private room gets the connection closed after about thirty tries.
    if (!room) return session.strike('room_not_found', `There is no room ${code}.`);
    if (room.full) return session.error('room_full', `Room ${code} is full.`);
    this.seat(session, room);
  }

  private seat(session: Session, room: Room): void {
    const member = room.addMember(session.id, session.token, session.name, session, session.botRoom !== null);
    if (member.bot) member.profile = session.botProfile;
    member.claim = session.claim;
    session.room = room;
    session.member = member;
    this.byToken.set(session.token, { room, member });
    // The joiner hears about the room at once; everybody else at the end of the tick.
    session.send({ t: 'room', room: room.info(), you: member.id });
  }

  private leave(session: Session): void {
    const { room, member } = session;
    if (!room || !member) return session.error('not_in_room', 'You are not in a room.');
    this.unseat(room, member, 'left');
    session.room = null;
    session.member = null;
  }

  private unseat(room: Room, member: Member, reason: 'left' | 'removed'): void {
    room.removeMember(member, reason);
    this.byToken.delete(member.token);
    if (room.empty || room.humans === 0) this.closeRoom(room);
  }

  /** Sends a bot's seat away (the host removed it, or it gave up): out of the room, its connection (if any) closed. */
  evict(room: Room, member: Member, session: Session | null): void {
    if (session) {
      session.room = null;
      session.member = null;
    }
    this.unseat(room, member, 'removed');
    session?.close(1000, 'bot removed');
  }

  private closeRoom(room: Room): void {
    if (this.rooms.get(room.code) !== room) return;
    this.rooms.delete(room.code);
    this.bots.removeRoom(room);
    for (const [token, seat] of this.byToken) if (seat.room === room) this.byToken.delete(token);
    this.log(`room ${room.code} closed`);
  }

  /** The connection is gone. A seated member keeps the seat for the grace period (the room removes them after it). */
  sessionClosed(session: Session): void {
    this.sessions.delete(session);
    const { room, member } = session;
    if (room && member && member.link === session) room.disconnect(member);
  }

  /** The seat a resume token holds, if its room still has that member (a seat whose grace ran out is forgotten here). */
  private liveSeat(token: string): { room: Room; member: Member } | undefined {
    const seat = this.byToken.get(token);
    if (!seat) return undefined;
    if (this.rooms.get(seat.room.code) === seat.room && seat.room.members.includes(seat.member)) return seat;
    this.byToken.delete(token);
    return undefined;
  }

  private random(n: number): Uint8Array {
    if (this.options.randomBytes) return this.options.randomBytes(n);
    const bytes = new Uint8Array(n);
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  }
}
