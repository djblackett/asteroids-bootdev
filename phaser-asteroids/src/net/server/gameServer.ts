import { sanitizeNickname } from '../../ranked/nickname';
import {
  PROTOCOL_VERSION,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  SERVER_TICK_RATE,
  SNAPSHOT_EVERY_TICKS,
  parseClientMessage,
  type ClientMessage,
  type ErrorCode,
  type ServerMessage,
} from '../protocol';
import { Room, type Member, type RoomTiming } from './room';

/** The server's view of one connection, whatever carries it (a WebSocket in production, an in-memory pipe in tests). */
export interface Transport {
  send(text: string): void;
  /** Closes the connection; the transport then calls `Session.closed()`. */
  close(code: number, reason: string): void;
}

/** WebSocket close codes used by the server. */
export const CLOSE_POLICY = 1008;
export const CLOSE_TOO_BIG = 1009;
export const CLOSE_HANDSHAKE_TIMEOUT = 4000;
export const CLOSE_IDLE = 4001;
export const CLOSE_REPLACED = 4002;
export const CLOSE_SHUTDOWN = 1001;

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
  /** Rate-limit hits and invalid messages a connection may accumulate (they decay by one per second) before it is closed. */
  maxStrikes: number;
  timing: Partial<RoomTiming>;
  /** Seeds round simulations (tests only). */
  seed?: number;
  /** Source of randomness for room codes and identities. Default: `crypto.getRandomValues`. */
  randomBytes?: (n: number) => Uint8Array;
  log?: (line: string) => void;
}

export const DEFAULT_SERVER_OPTIONS: ServerOptions = {
  maxRooms: 200,
  maxSessions: 1000,
  handshakeTicks: 5 * SERVER_TICK_RATE,
  idleTicks: 20 * SERVER_TICK_RATE,
  rateBurst: 90,
  ratePerSecond: 60,
  maxStrikes: 30,
  timing: {},
};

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
  private tokens: number;
  strikes = 0;
  private errorsSent = 0;

  constructor(
    private readonly server: GameServer,
    readonly transport: Transport,
    readonly remote: string,
  ) {
    this.openedAt = server.tickCount;
    this.lastHeard = server.tickCount;
    this.tokens = server.options.rateBurst;
  }

  get greetedYet(): boolean {
    return this.greeted;
  }

  send(message: ServerMessage | string): void {
    if (!this.open) return;
    this.transport.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** One text frame from the client. */
  receive(text: string): void {
    if (!this.open) return;
    this.lastHeard = this.server.tickCount;
    if (this.tokens < 1) {
      this.strike('rate_limited', 'Too many messages.');
      return;
    }
    this.tokens -= 1;
    const parsed = parseClientMessage(text);
    if (!parsed.ok) {
      this.strike('bad_message', parsed.error);
      return;
    }
    this.server.dispatch(this, parsed.value);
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
      this.close(CLOSE_POLICY, code === 'rate_limited' ? 'rate limited' : 'protocol violations');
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

  constructor(options: Partial<ServerOptions> = {}) {
    this.options = { ...DEFAULT_SERVER_OPTIONS, ...options, timing: { ...DEFAULT_SERVER_OPTIONS.timing, ...options.timing } };
  }

  log(line: string): void {
    this.options.log?.(line);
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
      room.tick();
      if (room.empty) this.closeRoom(room);
    }
  }

  /** Closes every connection (server shutdown). */
  shutdown(): void {
    for (const session of [...this.sessions]) session.close(CLOSE_SHUTDOWN, 'server shutting down');
  }

  stats(): { rooms: number; sessions: number; players: number } {
    let players = 0;
    for (const room of this.rooms.values()) players += room.members.length;
    return { rooms: this.rooms.size, sessions: this.sessions.size, players };
  }

  // --- messages -------------------------------------------------------------------------------------------------------------

  dispatch(session: Session, message: ClientMessage): void {
    if (message.t === 'hello') return this.hello(session, message);
    if (!session.greetedYet) return session.strike('bad_message', 'Say hello first.');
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
        const ok = message.t === 'start' ? room.start() : room.setMode(message.mode);
        if (!ok) session.error('wrong_phase', 'Not now: a round is in progress.');
        return;
      }
      case 'in': {
        // Inputs that arrive just after leaving a room are normal (they were in flight); they are dropped quietly.
        if (!session.room || !session.member) return;
        if (session.room.receiveInput(session.member, message.s, message.c) === 'violation') {
          session.strike('bad_message', 'Input sequence out of range.');
        }
        return;
      }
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
    if (seat && message.token) {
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
      seat.room.reconnect(seat.member, session);
      session.send(this.welcome(session, true));
      seat.room.broadcastInfo();
      this.log(`${session.remote} resumed ${seat.member.name} in ${seat.room.code}`);
      return;
    }

    session.greet();
    session.name = name.value;
    session.token = toHex(this.random(16));
    session.id = toHex(this.random(6));
    session.send(this.welcome(session, false));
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
    };
  }

  private create(session: Session, mode: Room['mode'], isPublic: boolean): void {
    if (session.room) return session.error('already_in_room', 'Leave your room first.');
    if (this.rooms.size >= this.options.maxRooms) return session.error('server_full', 'No more rooms can be opened right now.');
    let code = '';
    do {
      code = Array.from(this.random(ROOM_CODE_LENGTH), (b) => ROOM_CODE_ALPHABET[b % ROOM_CODE_ALPHABET.length]).join('');
    } while (this.rooms.has(code));
    const room = new Room({
      code,
      mode,
      public: isPublic,
      timing: this.options.timing,
      ...(this.options.seed !== undefined ? { seed: this.options.seed } : {}),
    });
    this.rooms.set(code, room);
    this.log(`${session.name} opened ${code} (${mode}${isPublic ? ', public' : ''})`);
    this.seat(session, room);
  }

  private join(session: Session, code: string): void {
    if (session.room) return session.error('already_in_room', 'Leave your room first.');
    const room = this.rooms.get(code);
    if (!room) return session.error('room_not_found', `There is no room ${code}.`);
    if (room.full) return session.error('room_full', `Room ${code} is full.`);
    this.seat(session, room);
  }

  private seat(session: Session, room: Room): void {
    const member = room.addMember(session.id, session.token, session.name, session);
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
    if (room.empty) this.closeRoom(room);
  }

  private closeRoom(room: Room): void {
    if (this.rooms.get(room.code) !== room) return;
    this.rooms.delete(room.code);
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
