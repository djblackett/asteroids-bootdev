import { describe, expect, it } from 'vitest';
import { PLAYER_TURN_SPEED } from '../../src/core/constants';
import { MAX_MESSAGE_BYTES, PROTOCOL_VERSION, parseClientMessage } from '../../src/net/protocol';
import { FakeClient, lobby, makeServer, playing, quiet, shipOf, ticks } from './harness';

describe('multiplayer input validation and authority', () => {
  it('refuses everything before hello, and closes a connection that never says it', () => {
    const server = makeServer();
    const c = new FakeClient(server);
    c.send({ t: 'create', mode: 'coop', public: true });
    expect(c.errors()).toEqual(['bad_message']);
    expect(server.rooms.size).toBe(0);
    ticks(server, 5 * 60);
    expect(c.closedWith?.code).toBe(4000);
  });

  it('refuses a client of another protocol version, and names that are not names', () => {
    const server = makeServer();
    const old = new FakeClient(server);
    old.send({ t: 'hello', v: PROTOCOL_VERSION + 1, name: 'Old' });
    expect(old.errors()).toEqual(['bad_version']);
    expect(old.closedWith?.code).toBe(1008);
    const sneaky = new FakeClient(server);
    sneaky.send({ t: 'hello', v: PROTOCOL_VERSION, name: '<img src=x onerror=alert(1)>' });
    expect(sneaky.errors()).toEqual(['bad_name']);
    expect(sneaky.last('welcome')).toBeUndefined();
  });

  it('refuses malformed, unknown, oversized and non-finite messages without acting on them', () => {
    const l = playing(1);
    const [c] = l.clients as [FakeClient];
    const before = c.errors().length;
    const bad = [
      'not json',
      '[]',
      '{"t":42}',
      '{"t":"teleport","x":100,"y":100}',
      '{"t":"setScore","score":99999}',
      '{"t":"in","s":0,"c":[[1e999,0,0]]}',
      '{"t":"in","s":0,"c":[["1",0,0]]}',
      '{"t":"in","s":0,"c":[[0,0,8]]}',
      '{"t":"in","s":-1,"c":[[0,0,0]]}',
      '{"t":"in","s":0.5,"c":[[0,0,0]]}',
      '{"t":"in","s":0,"c":[]}',
      `{"t":"in","s":0,"c":${JSON.stringify(Array.from({ length: 9 }, () => [0, 1, 1]))}}`,
      '{"t":"in","s":0,"c":[[0,0,0,90,3]]}',
      '{"t":"join","code":"../../etc"}',
      '{"t":"create","mode":"deathmatch","public":true}',
      `{"t":"ping","c":0,"pad":"${'x'.repeat(MAX_MESSAGE_BYTES)}"}`,
    ];
    const ship = shipOf(l, c);
    const at = { ...ship.position };
    for (const text of bad) c.send(text);
    ticks(l.server, 10);
    expect(c.errors().length - before).toBe(bad.length);
    expect(ship.position).toEqual(at);
    expect(ship.score).toBe(0);
  });

  it('never throws on random garbage', () => {
    let seed = 1;
    const rand = (): number => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    const pieces = ['{', '}', '[', ']', '"t"', ':', ',', '"in"', '"s"', '0', '-1', '1e309', 'null', 'true', '"c"', '"hello"', '"v"', '"name"'];
    for (let i = 0; i < 5000; i++) {
      const text = Array.from({ length: 1 + Math.floor(rand() * 14) }, () => pieces[Math.floor(rand() * pieces.length)]).join('');
      expect(() => parseClientMessage(text)).not.toThrow();
    }
  });

  it('clamps out-of-range controls to what a real stick can do (no super-speed turning or flying)', () => {
    const l = playing(1);
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    const ship = shipOf(l, c);
    const r0 = ship.rotation;
    c.send({ t: 'in', s: 0, c: [[50, 0, 0]] });
    l.server.tick();
    expect(((ship.rotation - r0 + 360) % 360)).toBeCloseTo(PLAYER_TURN_SPEED / 60, 6);
    const y0 = ship.position.y;
    c.send({ t: 'in', s: 1, c: [[0, 1e6, 0]] });
    l.server.tick();
    expect(Math.hypot(ship.position.y - y0)).toBeLessThanOrEqual(300 / 60 + 1e-9);
  });

  it("a client can only ever drive its own ship: fields naming another player or room are ignored", () => {
    const l = playing(2);
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const victim = shipOf(l, b);
    const at = { ...victim.position };
    for (let i = 0; i < 20; i++) {
      a.send({ t: 'in', s: i, c: [[1, 1, 1]], player: victim.playerNumber, id: b.id, ship: victim.playerNumber, room: l.code });
      l.server.tick();
    }
    expect(victim.position).toEqual(at);
    expect(shipOf(l, a).position).not.toEqual(at);
  });

  it('ignores replayed or duplicate input and refuses a sequence jump far ahead', () => {
    const l = playing(1);
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    const member = l.room.members[0]!;
    c.send({ t: 'in', s: 0, c: [[0, 1, 0], [0, 1, 0]] });
    c.send({ t: 'in', s: 0, c: [[0, 1, 0], [0, 1, 0]] });
    expect(member.queue).toHaveLength(2);
    c.send({ t: 'in', s: 1_000_000, c: [[0, 1, 0]] });
    expect(member.queue).toHaveLength(2);
    expect(c.errors()).toContain('bad_message');
  });

  it('caps the input queue: a client cannot bank commands to act faster than one per tick', () => {
    const l = playing(1);
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    const member = l.room.members[0]!;
    for (let s = 0; s < 40; s += 8) c.send({ t: 'in', s, c: Array.from({ length: 8 }, () => [0, 1, 0]) });
    expect(member.queue.length).toBeLessThanOrEqual(6);
    const ship = shipOf(l, c);
    const y0 = ship.position.y;
    l.server.tick();
    expect(Math.abs(ship.position.y - y0)).toBeCloseTo(300 / 60, 6);
  });

  it('a client that stops sending lets go of its controls instead of flying on forever', () => {
    const l = playing(1);
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    const ship = shipOf(l, c);
    c.send({ t: 'in', s: 0, c: [[0, 1, 0]] });
    ticks(l.server, 20);
    const y = ship.position.y;
    ticks(l.server, 20);
    expect(ship.position.y).toBe(y);
  });

  it('rate-limits a flooding connection and then closes it', () => {
    const server = makeServer();
    const c = new FakeClient(server);
    c.hello('Fla');
    for (let i = 0; i < 300 && !c.closedWith; i++) c.send({ t: 'ping', c: i });
    expect(c.errors()).toContain('rate_limited');
    expect(c.closedWith?.code).toBe(1008);
    expect(server.sessions.size).toBe(0);
  });

  it('normal play (inputs every two ticks plus pings) never trips the rate limit', () => {
    const l = playing(1);
    const [c] = l.clients as [FakeClient];
    for (let t = 0; t < 60 * 30; t++) {
      if (t % 2 === 0) c.send({ t: 'in', s: t, c: [[0, 0, 0], [0, 0, 0]] });
      if (t % 120 === 0) c.send({ t: 'ping', c: t });
      l.server.tick();
    }
    expect(c.errors()).toEqual([]);
    expect(c.closedWith).toBeNull();
  });

  it('closes a connection that goes silent, and refuses connections past the server limit', () => {
    const server = makeServer({ maxSessions: 2 });
    const a = new FakeClient(server);
    a.hello('Ada');
    new FakeClient(server).hello('Bix');
    expect(() => new FakeClient(server)).toThrow('refused');
    ticks(server, 20 * 60);
    expect(a.closedWith?.code).toBe(4001);
  });

  it('tells a client which room codes do not exist, without revealing anything else', () => {
    const l = lobby(1);
    const c = new FakeClient(l.server);
    c.hello('Bix');
    c.send({ t: 'join', code: l.code === 'ZZZZ' ? 'YYYY' : 'ZZZZ' });
    expect(c.last('error')).toMatchObject({ code: 'room_not_found' });
    expect(c.last('room')).toBeUndefined();
  });

  it('never sends a resume token to anyone but its owner', () => {
    const l = playing(3);
    const tokens = l.clients.map((c) => c.last('welcome')!.token);
    for (const [i, client] of l.clients.entries()) {
      const others = tokens.filter((_, j) => j !== i);
      for (const frame of client.frames) for (const token of others) expect(frame.includes(token)).toBe(false);
    }
  });
});
