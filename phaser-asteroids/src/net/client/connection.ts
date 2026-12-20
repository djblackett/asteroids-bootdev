import { PROTOCOL_VERSION, type ClientMessage, type ErrorCode, type RoomMode, type ServerMessage } from '../protocol';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** The parts of the browser WebSocket used here (Node 22+ has the same global). */
interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
type SocketFactory = (url: string) => SocketLike;

export interface ConnectionOptions {
  url: string;
  name: string;
  /** Resume token from an earlier connection in this tab (see `sessionStorage` in the scene). */
  token?: string;
  socket?: SocketFactory;
  now?: () => number;
  /**
   * How long to keep trying to resume after the connection drops. The server may take 20 s to notice a dead link and then keeps
   * the seat for 15 s more, so this covers both.
   */
  resumeForMs?: number;
  /** Hearing nothing for this long on an open connection means the link is dead: the socket is given up and resumed on a new one. */
  silenceMs?: number;
  /** How long one attempt to resume may take to be welcomed. */
  attemptTimeoutMs?: number;
}

const OPEN = 1;
const PING_EVERY_MS = 2000;
/** Closes after which retrying is pointless: replaced by another tab, refused by policy (version, protocol abuse), shut down. */
const FINAL_CLOSE_CODES = new Set([1000, 1008, 1009, 4002]);
/** The server's rate limit. Worth coming back from, but a client that keeps hitting it stops. */
const RATE_LIMITED_CODE = 4003;
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_WINDOW_MS = 60_000;
/** What this client closes a socket with when it gives up on it. */
const ABANDONED_CODE = 4004;
const DEFAULT_RESUME_FOR_MS = 30_000;
const DEFAULT_SILENCE_MS = 8000;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 6000;
/** The first connection gets longer: there is no seat to lose yet, and a phone may be waking its radio. */
const FIRST_ATTEMPT_TIMEOUT_MS = 10_000;
const WATCH_EVERY_MS = 1000;
/** A watch timer this late means the page was frozen or throttled, so the silence says nothing about the link. */
const WATCH_LATE_MS = 3000;

const instanceId = (): string => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

export class ConnectionError extends Error {
  constructor(
    readonly code: ErrorCode | 'unreachable' | 'closed',
    message: string,
  ) {
    super(message);
  }
}

/**
 * One client's link to the multiplayer server: says hello, keeps the connection alive with pings (which also measure the round
 * trip), and if the link drops or falls silent unexpectedly, reconnects and resumes the same seat with its token for up to
 * `resumeForMs`.
 */
export class NetConnection {
  state: ConnectionState = 'connecting';
  id = '';
  token: string;
  name: string;
  /** Smoothed round-trip time in ms (null until the first pong). */
  rttMs: number | null = null;
  /** Why the connection ended for good, once `state` is closed. */
  closeReason = '';
  /** Whether the last welcome gave back an existing seat (the server then re-sends the room). */
  resumed = false;
  /** Whether the server paces snapshots by acknowledgements (its welcome said `acks`): only then does the client send them. */
  snapshotAcks = false;
  /** The room modes the server offers (its welcome's `modes`; both for a server that does not say). */
  modes: RoomMode[] = ['coop', 'versus'];
  /** Whether the server lets the host of a private co-op room add bots (its welcome's `bots`): at most `max`; `profiles`: development servers only. */
  bots: { max: number; profiles: string[] } | null = null;

  private socket: SocketLike | null = null;
  private readonly listeners = new Set<(m: ServerMessage) => void>();
  private readonly stateListeners = new Set<(s: ConnectionState) => void>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attemptTimer: ReturnType<typeof setTimeout> | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private heardAt = 0;
  private watchedAt = 0;
  private readonly instance = instanceId();
  private attempts = 0;
  private rateLimitCloses: number[] = [];
  private droppedAt = 0;
  private attempt = 0;
  private wanted = true;
  private readonly makeSocket: SocketFactory;
  private readonly now: () => number;

  constructor(private readonly options: ConnectionOptions) {
    this.token = options.token ?? '';
    this.name = options.name;
    this.makeSocket = options.socket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.now = options.now ?? (() => performance.now());
  }

  /** Opens the connection; resolves once the server has welcomed this client. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const stop = this.on((m) => {
        if (m.t === 'welcome' && !settled) {
          settled = true;
          stopState();
          stop();
          resolve();
        } else if (m.t === 'error' && !settled && (m.code === 'bad_version' || m.code === 'bad_name' || m.code === 'server_full')) {
          settled = true;
          stopState();
          stop();
          this.close();
          reject(new ConnectionError(m.code, m.msg));
        }
      });
      const stopState = this.onState((s) => {
        if (s === 'closed' && !settled) {
          settled = true;
          stop();
          stopState();
          reject(new ConnectionError('unreachable', this.closeReason || 'Could not reach the multiplayer server.'));
        }
      });
      this.open();
    });
  }

  on(fn: (m: ServerMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onState(fn: (s: ConnectionState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  send(message: ClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== OPEN || this.state !== 'open') return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  /** Ends the connection for good (no resume). */
  close(): void {
    this.wanted = false;
    this.stopTimers();
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, 'bye');
    this.setState('closed');
  }

  private open(): void {
    let socket: SocketLike;
    try {
      socket = this.makeSocket(this.options.url);
    } catch (e) {
      this.closeReason = e instanceof Error ? e.message : String(e);
      this.setState('closed');
      return;
    }
    this.socket = socket;
    const timeout = this.state === 'connecting' ? FIRST_ATTEMPT_TIMEOUT_MS : (this.options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS);
    this.attemptTimer = setTimeout(() => this.abandon(), timeout);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      socket.send(
        JSON.stringify({
          t: 'hello',
          v: PROTOCOL_VERSION,
          name: this.name,
          ...(this.token ? { token: this.token } : {}),
          k: this.instance,
          n: ++this.attempts,
        } satisfies ClientMessage),
      );
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket || typeof ev.data !== 'string') return;
      this.heardAt = this.now();
      let message: ServerMessage;
      try {
        message = JSON.parse(ev.data) as ServerMessage;
      } catch {
        return;
      }
      this.handle(message);
    };
    socket.onerror = () => undefined;
    socket.onclose = (ev) => {
      if (this.socket === socket) this.lost(ev.code, ev.reason);
    };
  }

  /** Gives up on the current socket. A dead link may never report the close, so nothing waits for it. */
  private abandon(): void {
    const socket = this.socket;
    if (!socket) return;
    this.lost(1006, '');
    socket.close(ABANDONED_CODE, 'link lost');
  }

  /** The current socket is finished, whoever decided it. */
  private lost(code: number, reason: string): void {
    this.socket = null;
    this.stopTimers();
    if (!this.wanted) return this.setState('closed');
    const final = FINAL_CLOSE_CODES.has(code) || (code === RATE_LIMITED_CODE && this.rateLimitedTooOften());
    const wasOpen = this.state === 'open';
    if (!final && this.token && (wasOpen || this.state === 'reconnecting')) {
      if (wasOpen) this.droppedAt = this.now();
      this.scheduleRetry();
      return;
    }
    this.closeReason = reason || (final ? 'The server closed the connection.' : 'Could not reach the multiplayer server.');
    this.setState('closed');
  }

  private rateLimitedTooOften(): boolean {
    const now = this.now();
    this.rateLimitCloses = [...this.rateLimitCloses.filter((at) => now - at < RATE_LIMIT_WINDOW_MS), now];
    return this.rateLimitCloses.length > RATE_LIMIT_RETRIES;
  }

  private scheduleRetry(): void {
    const resumeFor = this.options.resumeForMs ?? DEFAULT_RESUME_FOR_MS;
    if (this.now() - this.droppedAt > resumeFor) {
      this.closeReason = 'Lost the connection to the server.';
      this.setState('closed');
      return;
    }
    this.setState('reconnecting');
    const delay = Math.min(2000, 250 * 2 ** this.attempt++);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted) this.open();
    }, delay);
  }

  private handle(message: ServerMessage): void {
    if (message.t === 'welcome') {
      this.id = message.id;
      this.token = message.token;
      this.name = message.name;
      this.resumed = message.resumed;
      this.snapshotAcks = message.acks === true;
      this.modes = message.modes?.length ? message.modes : ['coop', 'versus'];
      this.bots = message.bots ? { max: message.bots.max, profiles: message.bots.profiles ?? [] } : null;
      this.attempt = 0;
      if (this.attemptTimer) clearTimeout(this.attemptTimer);
      this.attemptTimer = null;
      this.setState('open');
      this.startPing();
      this.startWatch();
    } else if (message.t === 'pong') {
      const sample = this.now() - message.c;
      this.rttMs = this.rttMs === null ? sample : this.rttMs * 0.8 + sample * 0.2;
    }
    for (const fn of [...this.listeners]) fn(message);
  }

  private startPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    const ping = (): void => void this.send({ t: 'ping', c: this.now() });
    ping();
    this.pingTimer = setInterval(ping, PING_EVERY_MS);
  }

  /** Watches for a link that has stopped delivering without ever closing (snapshots or pongs should arrive all the time). */
  private startWatch(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchedAt = this.heardAt = this.now();
    this.watchTimer = setInterval(() => {
      const now = this.now();
      const late = now - this.watchedAt > WATCH_LATE_MS;
      this.watchedAt = now;
      if (late) this.heardAt = now;
      else if (now - this.heardAt >= (this.options.silenceMs ?? DEFAULT_SILENCE_MS)) this.abandon();
    }, WATCH_EVERY_MS);
  }

  private stopTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.attemptTimer) clearTimeout(this.attemptTimer);
    this.attemptTimer = null;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    for (const fn of [...this.stateListeners]) fn(state);
  }
}
