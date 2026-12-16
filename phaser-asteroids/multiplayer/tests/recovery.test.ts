/** The client's side of recovery, against a hand-driven socket and clock. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetConnection, type ConnectionOptions } from '../../src/net/client/connection';
import { OnlineGame } from '../../src/net/client/onlineGame';
import { PROTOCOL_VERSION, type ServerMessage, type SnapshotMessage } from '../../src/net/protocol';

class FakeSocket {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  closed: { code?: number } | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  /** The client gives up on this socket. Like a dead link, nothing comes back. */
  close(code?: number): void {
    this.closed = { code };
    this.readyState = 2;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(m: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  drop(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  welcome(resumed = false, token = 'f'.repeat(32)): void {
    this.open();
    this.receive({ t: 'welcome', v: PROTOCOL_VERSION, id: 'me', token, name: 'Ada', tickRate: 60, snapshotEvery: 2, resumed });
  }
  get hello(): Record<string, unknown> {
    return this.sent.find((m) => m.t === 'hello')!;
  }
}

let sockets: FakeSocket[] = [];
let conns: NetConnection[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
});
afterEach(() => {
  for (const c of conns.splice(0)) c.close();
  vi.useRealTimers();
});

function connection(options: Partial<ConnectionOptions> = {}): NetConnection {
  const conn = new NetConnection({
    url: 'ws://test/mp',
    name: 'Ada',
    now: () => Date.now(),
    socket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    ...options,
  });
  conns.push(conn);
  return conn;
}

function connected(options: Partial<ConnectionOptions> = {}): NetConnection {
  const conn = connection(options);
  void conn.connect();
  sockets[0]!.welcome();
  return conn;
}

const socket = (i: number): FakeSocket => sockets[i]!;
const latest = (): FakeSocket => sockets[sockets.length - 1]!;
const wait = (ms: number): void => void vi.advanceTimersByTime(ms);

describe('noticing a dead link', () => {
  it('rides out 6 s of silence on the same connection', () => {
    const conn = connected();
    wait(6000);
    expect(conn.state).toBe('open');
    expect(sockets).toHaveLength(1);
  });

  it('gives up on a silent socket after 8 s and resumes on a new one', () => {
    const conn = connected();
    wait(9500);
    expect(conn.state).toBe('reconnecting');
    expect(socket(0).closed).not.toBeNull();
    socket(1).welcome(true);
    expect(conn.state).toBe('open');
    expect(socket(1).hello).toMatchObject({ token: 'f'.repeat(32), k: socket(0).hello.k, n: 2 });
  });

  it('is not fooled while the link answers', () => {
    const conn = connected();
    for (let s = 0; s < 30; s++) {
      wait(1000);
      socket(0).receive({ t: 'pong', c: 0, tick: 0 });
    }
    expect(conn.state).toBe('open');
    expect(sockets).toHaveLength(1);
  });

  it('does not count time in which the page itself was not running', () => {
    const conn = connected();
    vi.setSystemTime(Date.now() + 60_000);
    wait(1500);
    expect(conn.state).toBe('open');
  });

  it('ignores anything an abandoned socket still says', () => {
    const conn = connected();
    const seen: string[] = [];
    conn.on((m) => seen.push(m.t));
    wait(9500);
    socket(0).receive({ t: 'left', reason: 'removed' });
    socket(0).drop(4002);
    expect(seen).toEqual([]);
    expect(conn.state).toBe('reconnecting');
  });
});

describe('bounded reconnection', () => {
  it('times out an attempt that hears nothing and tries again', () => {
    connected();
    socket(0).drop(1006);
    wait(300);
    expect(sockets).toHaveLength(2);
    wait(7000);
    expect(sockets.length).toBeGreaterThanOrEqual(3);
    expect(socket(1).closed).not.toBeNull();
  });

  it('keeps trying past the server’s idle timeout, then stops for good', () => {
    const conn = connected();
    socket(0).drop(1006);
    wait(25_000);
    expect(conn.state).toBe('reconnecting');
    wait(20_000);
    expect(conn.state).toBe('closed');
    expect(conn.closeReason).toMatch(/lost/i);
    const attempts = sockets.length;
    expect(attempts).toBeLessThan(16);
    wait(60_000);
    expect(sockets).toHaveLength(attempts);
  });

  it('fails a first connection that is never answered', async () => {
    const conn = connection();
    const result = conn.connect().then(
      () => 'connected',
      (e: Error) => e.message,
    );
    wait(10_000);
    expect(await result).toMatch(/reach/i);
    expect(sockets).toHaveLength(1);
  });

  it('recovers from a rate-limit close, but not for ever', () => {
    const conn = connected();
    for (let i = 0; i < 3; i++) {
      latest().drop(4003, 'rate limited');
      expect(conn.state).toBe('reconnecting');
      wait(2500);
      latest().welcome(true);
      expect(conn.state).toBe('open');
    }
    latest().drop(4003, 'rate limited');
    expect(conn.state).toBe('closed');
    expect(conn.closeReason).toBe('rate limited');
  });

  it.each([1000, 1008, 1009, 4002])('does not come back after close code %i', (code) => {
    const conn = connected();
    socket(0).drop(code, 'no');
    wait(30_000);
    expect(conn.state).toBe('closed');
    expect(sockets).toHaveLength(1);
  });
});

const room = { code: 'ABCD', mode: 'coop', phase: 'playing', public: true, round: 1, phaseTicks: 0, maxPlayers: 8, lastResult: null, members: [] } as const;

const snap = (tick: number): SnapshotMessage => ({
  t: 'snap', tick, round: 1, ack: -1, me: null, over: false, time: tick / 60, ships: [], ast: [], shots: [], ufos: [], ushots: [], pups: [],
  lasers: [], pfx: [], vfx: [], lfx: [], shake: 0, slow: 0, combo: [0], ev: [{ type: 'shot_fired', player: 5 }],
});

describe('session recovery', () => {
  it('leaves the room behind when the seat was gone, and says so', () => {
    const conn = connected();
    const game = new OnlineGame(conn, { now: () => Date.now() });
    socket(0).receive({ t: 'room', room: { ...room, members: [] }, you: 'me' });
    const seen: ServerMessage[] = [];
    game.on((m) => seen.push(m));
    socket(0).drop(1006);
    wait(300);
    socket(1).welcome(false, 'e'.repeat(32));
    expect(game.room).toBeNull();
    expect(seen).toContainEqual({ t: 'left', reason: 'removed' });
  });

  it('keeps the room when the seat was resumed', () => {
    const conn = connected();
    const game = new OnlineGame(conn, { now: () => Date.now() });
    socket(0).receive({ t: 'room', room: { ...room, members: [] }, you: 'me' });
    socket(0).drop(1006);
    wait(300);
    socket(1).welcome(true);
    expect(game.room?.code).toBe('ABCD');
  });

  it('does not play a stall’s worth of sounds at once', () => {
    const conn = connected();
    const game = new OnlineGame(conn, { now: () => Date.now() });
    for (let tick = 2; tick <= 80; tick += 2) socket(0).receive(snap(tick));
    const events = game.update(1 / 60, () => ({ rotate: 0, move: 0, shoot: false }));
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThanOrEqual(16);
  });

  it('presents every event when snapshots arrive on time', () => {
    const conn = connected();
    const game = new OnlineGame(conn, { now: () => Date.now() });
    let presented = 0;
    for (let tick = 2; tick <= 120; tick += 2) {
      socket(0).receive(snap(tick));
      wait(33.34);
      presented += game.update(1 / 30, () => ({ rotate: 0, move: 0, shoot: false })).length;
    }
    expect(presented).toBeGreaterThanOrEqual(56);
  });
});
