import { PROTOCOL_VERSION, type ClientMessage, type ErrorCode, type ServerMessage } from '../protocol';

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
  /** How long to keep trying to resume after the connection drops (the server keeps a seat for 15 s). */
  resumeForMs?: number;
}

const OPEN = 1;
const PING_EVERY_MS = 2000;
/** Closes after which retrying is pointless: replaced by another tab, refused by policy (version, flooding), shut down. */
const FINAL_CLOSE_CODES = new Set([1000, 1008, 1009, 4002]);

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
 * trip), and if the link drops unexpectedly, reconnects and resumes the same seat with its token for up to `resumeForMs`.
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

  private socket: SocketLike | null = null;
  private readonly listeners = new Set<(m: ServerMessage) => void>();
  private readonly stateListeners = new Set<(s: ConnectionState) => void>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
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
    this.socket?.close(1000, 'bye');
    this.socket = null;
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
    socket.onopen = () => {
      socket.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: this.name, ...(this.token ? { token: this.token } : {}) } satisfies ClientMessage));
    };
    socket.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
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
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopTimers();
      if (!this.wanted) return this.setState('closed');
      const final = FINAL_CLOSE_CODES.has(ev.code);
      const wasOpen = this.state === 'open';
      if (!final && this.token && (wasOpen || this.state === 'reconnecting')) {
        if (wasOpen) this.droppedAt = this.now();
        this.scheduleRetry();
        return;
      }
      this.closeReason = ev.reason || (final ? 'The server closed the connection.' : 'Could not reach the multiplayer server.');
      this.setState('closed');
    };
  }

  private scheduleRetry(): void {
    const resumeFor = this.options.resumeForMs ?? 14000;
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
      this.attempt = 0;
      this.setState('open');
      this.startPing();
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

  private stopTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    for (const fn of [...this.stateListeners]) fn(state);
  }
}
