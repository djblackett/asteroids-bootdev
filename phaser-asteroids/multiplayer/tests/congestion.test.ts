import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, parseClientMessage, type ServerMessage, type SnapshotMessage } from '../../src/net/protocol';
import { CLOSE_CONGESTED, type GameServer, type Session } from '../../src/net/server/gameServer';
import { MAX_BUFFERED_BYTES, SEND_GATE_BYTES, type OutboundPolicy } from '../../src/net/server/outbound';
import { FakeClient, makeServer, playing, quiet, ticks, tickUntil, worldPart } from './harness';

/** A client whose socket reports `buffered` bytes still waiting (a link that has stopped taking data). */
class StuckClient {
  readonly frames: string[] = [];
  closedWith: { code: number; reason: string } | null = null;
  buffered = 0;
  readonly session: Session;

  constructor(server: GameServer) {
    const session = server.connect(
      {
        send: (text) => void this.frames.push(text),
        buffered: () => this.buffered,
        close: (code, reason) => (this.closedWith = { code, reason }),
      },
      'stuck',
    );
    if (!session) throw new Error('refused');
    this.session = session;
  }

  send(message: object): void {
    this.session.receive(JSON.stringify(message));
  }

  snaps(): SnapshotMessage[] {
    return this.frames.filter((f) => f.startsWith('{"t":"snap"')).map((f) => JSON.parse(f) as SnapshotMessage);
  }
}

function roomWithStuck(policy: OutboundPolicy = 'fresh') {
  const server = makeServer({ outbound: policy });
  const l = playing(3, 'coop', server);
  const stuck = new StuckClient(server);
  stuck.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Zed' });
  stuck.send({ t: 'join', code: l.code });
  tickUntil(server, () => stuck.snaps().length > 0);
  return { ...l, stuck };
}

describe('one congested connection', () => {
  it('costs the others nothing: every one of them still gets every snapshot, identical, and the room keeps time', () => {
    const l = roomWithStuck();
    const before = l.clients.map((c) => c.snaps().length);
    const tick = l.room.tickCount;
    l.stuck.buffered = 50 * SEND_GATE_BYTES;
    ticks(l.server, 600);
    expect(l.room.tickCount).toBe(tick + 600);
    for (const [i, c] of l.clients.entries()) expect(c.snaps().length - (before[i] as number)).toBe(300);
    const last = l.clients.map((c) => worldPart(c.frames.filter((f) => f.startsWith('{"t":"snap"')).at(-1) as string));
    expect(new Set(last).size).toBe(1);
  });

  it('holds at most one snapshot for it, and then sends the newest with every event it missed', () => {
    const l = roomWithStuck();
    const sent = l.stuck.snaps().length;
    l.stuck.buffered = 50 * SEND_GATE_BYTES;
    quiet(l.sim);
    ticks(l.server, 100);
    // A shot from another ship, while the stuck link is stuck.
    l.clients[0]?.input({ shoot: true });
    ticks(l.server, 20);
    expect(l.stuck.snaps().length).toBe(sent);
    expect(l.stuck.session.outbound.stats.superseded).toBeGreaterThanOrEqual(59);
    l.stuck.buffered = 0;
    ticks(l.server, 1);
    const snaps = l.stuck.snaps();
    expect(snaps.length).toBe(sent + 1);
    const newest = snaps.at(-1) as SnapshotMessage;
    expect(newest.tick).toBeGreaterThanOrEqual(l.room.tickCount - 1);
    expect(newest.ev.some((e) => e.type === 'shot_fired')).toBe(true);
  });

  it('is closed with a code it may resume from once over a megabyte waits for it, and never under legacy', () => {
    for (const policy of ['fresh', 'legacy'] as const) {
      const l = roomWithStuck(policy);
      l.stuck.buffered = MAX_BUFFERED_BYTES + 1;
      ticks(l.server, 10);
      if (policy === 'fresh') expect(l.stuck.closedWith?.code).toBe(CLOSE_CONGESTED);
      else expect(l.stuck.closedWith).toBeNull();
      // The seat is kept for the grace period, as for any dropped connection.
      expect(l.room.members).toHaveLength(4);
    }
  });

  it('legacy still writes every snapshot into a backed-up socket', () => {
    const l = roomWithStuck('legacy');
    const sent = l.stuck.snaps().length;
    l.stuck.buffered = 50 * SEND_GATE_BYTES;
    ticks(l.server, 120);
    expect(l.stuck.snaps().length - sent).toBe(60);
  });
});

describe('snapshot acknowledgements', () => {
  const welcomeOf = (server: GameServer): Extract<ServerMessage, { t: 'welcome' }> => {
    const c = new FakeClient(server);
    return c.hello('Ada');
  };

  it('are invited only by a server that paces by them', () => {
    expect(welcomeOf(makeServer()).acks).toBe(true);
    expect(welcomeOf(makeServer({ outbound: 'legacy' })).acks).toBeUndefined();
  });

  it('parse as a field of an input batch and as a message of their own, and nothing else passes', () => {
    expect(parseClientMessage('{"t":"in","s":3,"c":[[0,0,0]],"a":120}')).toEqual({ ok: true, value: { t: 'in', s: 3, c: [[0, 0, 0]], a: 120 } });
    expect(parseClientMessage('{"t":"ack","a":120}')).toEqual({ ok: true, value: { t: 'ack', a: 120 } });
    for (const bad of ['{"t":"ack"}', '{"t":"ack","a":-1}', '{"t":"ack","a":1.5}', '{"t":"ack","a":"9"}', '{"t":"in","s":3,"c":[[0,0,0]],"a":-4}']) {
      expect(parseClientMessage(bad).ok).toBe(false);
    }
  });

  it('feed the pacing, cost no strikes at the rate a client sends them, and are ignored outside a room', () => {
    const l = playing(2);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    b.send({ t: 'ack', a: 0 });
    for (let i = 0; i < 600; i++) {
      l.server.tick();
      const newest = a.lastSnap().tick;
      if (i % 2 === 0) a.send({ t: 'in', s: a.seq, c: [[0, 0, 0], [0, 0, 0]], a: newest });
      a.seq += i % 2 === 0 ? 2 : 0;
      b.send({ t: 'ack', a: b.lastSnap().tick });
    }
    for (const c of [a, b]) {
      const view = c.session.outbound.view();
      expect(view.feedback).toBe(true);
      expect(view.stats.acks).toBeGreaterThan(250);
      expect(c.session.strikes).toBe(0);
      expect(c.errors()).toEqual([]);
    }
    const outside = new FakeClient(l.server);
    outside.hello('Out');
    outside.send({ t: 'ack', a: 5 });
    expect(outside.errors()).toEqual([]);
  });

  it('cannot hurt anyone but the client that sends them', () => {
    const l = playing(2);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const before = b.snaps().length;
    // Acknowledging ticks never sent, far in the future, or going backwards.
    for (let i = 0; i < 120; i++) {
      a.send({ t: 'ack', a: 2 ** 31 - 1 });
      a.send({ t: 'ack', a: 0 });
      l.server.tick();
    }
    expect(b.snaps().length - before).toBe(60);
    expect(a.session.outbound.view().feedback).toBe(false);
  });
});
