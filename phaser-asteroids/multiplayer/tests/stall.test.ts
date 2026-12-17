/**
 * A silent link delivers everything it held at once. The server must tell that apart from a flood, must not act out what the
 * player pressed seconds ago, and must not let a late connection attempt take a seat back.
 */
import { describe, expect, it } from 'vitest';
import { LASER_BEAM_MAX_SHOTS } from '../../src/core/constants';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { INPUT_POLICIES, PROTOCOL_VERSION, encodeInput, parseClientMessage } from '../../src/net/protocol';
import { GameServer } from '../../src/net/server/gameServer';
import { FakeClient, makeServer, playing, quiet, shipOf, ticks } from './harness';

const HZ = 60;

/** What a real client sends for `n` ticks of play: a batch of two commands every other tick, and a ping every 2 s. */
function produced(c: FakeClient, n: number, input: (tick: number) => Partial<PlayerInput> = () => ({})): object[] {
  const messages: object[] = [];
  for (let t = 0; t < n; t += 2) {
    messages.push({ t: 'in', s: c.seq, c: [encodeInput({ ...NO_INPUT, ...input(t) }), encodeInput({ ...NO_INPUT, ...input(t + 1) })] });
    c.seq += 2;
    if (t % (2 * HZ) === 0) messages.push({ t: 'ping', c: t });
  }
  return messages;
}

const deliver = (c: FakeClient, messages: object[]): void => messages.forEach((m) => c.send(m));

describe('a stalled link', () => {
  it.each([2, 5, 10, 19])('the backlog of a %i s stall arriving at once costs no strikes and keeps the connection', (seconds) => {
    const l = playing(1);
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    ticks(l.server, seconds * HZ);
    deliver(c, produced(c, seconds * HZ));
    expect(c.errors()).toEqual([]);
    expect(c.closedWith).toBeNull();
    expect(c.session.strikes).toBe(0);
  });

  it('survives stall after stall', () => {
    const l = playing(1);
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    for (let i = 0; i < 8; i++) {
      ticks(l.server, 5 * HZ);
      deliver(c, produced(c, 5 * HZ));
      for (let t = 0; t < HZ; t++) {
        if (t % 2 === 0) deliver(c, produced(c, 2));
        l.server.tick();
      }
    }
    expect(c.errors()).toEqual([]);
    expect(c.closedWith).toBeNull();
    expect(l.room.members).toHaveLength(1);
  });

  it('forgives a server that froze: the gap is measured in real time, not in ticks it never ran', () => {
    let now = 0;
    const server = new GameServer({ clock: () => now });
    const c = new FakeClient(server);
    c.hello('Ada');
    now += 5000;
    deliver(c, produced(c, 5 * HZ));
    expect(c.errors()).toEqual([]);
    expect(c.closedWith).toBeNull();
  });

  it('lets through no more than the rate limit would have allowed over the silence', () => {
    const server = makeServer();
    const c = new FakeClient(server);
    c.hello('Ada');
    ticks(server, 5 * HZ);
    for (let i = 0; i < 5 * 60; i++) c.send({ t: 'ping', c: i });
    expect(c.errors()).toEqual([]);
    c.send({ t: 'ping', c: 0 });
    expect(c.errors()).toEqual(['rate_limited']);
  });

  it('gives no extra allowance to anything but inputs and pings', () => {
    const server = makeServer();
    const c = new FakeClient(server);
    c.hello('Ada');
    ticks(server, 10 * HZ);
    for (let i = 0; i < 400 && !c.closedWith; i++) c.send({ t: 'list' });
    expect(c.closedWith?.code).toBe(4003);
    expect(c.all('rooms').length).toBeLessThanOrEqual(90);
  });

  it('judges the allowance by what a frame is, not by how it starts', () => {
    const server = makeServer();
    const c = new FakeClient(server);
    c.hello('Ada');
    ticks(server, 10 * HZ);
    for (let i = 0; i < 400 && !c.closedWith; i++) c.send('{"t":"ping","c":0,"t":"list"}');
    expect(c.closedWith?.code).toBe(4003);
    expect(c.all('rooms').length).toBeLessThanOrEqual(90);
  });

  it('gives no extra allowance to oversized frames dressed up as inputs', () => {
    const server = makeServer();
    const c = new FakeClient(server);
    c.hello('Ada');
    ticks(server, 10 * HZ);
    const frame = JSON.stringify({ t: 'in', s: 0, c: [[0, 0, 0]], pad: 'x'.repeat(2000) });
    for (let i = 0; i < 400 && !c.closedWith; i++) c.send(frame);
    expect(c.closedWith?.code).toBe(4003);
  });

  it('caps the backlog however long the silence', () => {
    const server = makeServer({ idleTicks: 600 * HZ });
    const c = new FakeClient(server);
    c.hello('Ada');
    ticks(server, 300 * HZ);
    let sent = 0;
    for (; sent < 5000 && !c.closedWith; sent++) c.send({ t: 'ping', c: sent });
    expect(c.closedWith?.code).toBe(4003);
    expect(sent).toBeLessThan(900);
  });

  it('expires the allowance: it cannot be saved up and spent later', () => {
    const server = makeServer();
    const c = new FakeClient(server);
    c.hello('Ada');
    ticks(server, 10 * HZ);
    c.send({ t: 'ping', c: 0 });
    for (let s = 1; s <= 8; s++) {
      ticks(server, HZ);
      c.send({ t: 'ping', c: s });
    }
    for (let i = 0; i < 300 && !c.closedWith; i++) c.send({ t: 'ping', c: i });
    expect(c.closedWith?.code).toBe(4003);
  });

  it('closes a flood with its own code, and protocol abuse with the policy code', () => {
    const flood = new FakeClient(makeServer());
    flood.hello('Fla');
    for (let i = 0; i < 300 && !flood.closedWith; i++) flood.send({ t: 'ping', c: i });
    expect(flood.closedWith).toEqual({ code: 4003, reason: 'rate limited' });
    const abuse = new FakeClient(makeServer());
    abuse.hello('Abe');
    for (let i = 0; i < 300 && !abuse.closedWith; i++) abuse.send('{"t":"teleport"}');
    expect(abuse.closedWith?.code).toBe(1008);
  });
});

describe.each(INPUT_POLICIES)('obsolete inputs (%s)', (inputPolicy) => {
  const playing1 = () => playing(1, 'coop', makeServer({ inputPolicy }));

  it('a stall’s backlog is not acted out: no late laser, boost, shots or flying', () => {
    const l = playing1();
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    const ship = shipOf(l, c);
    const at = { ...ship.position };
    ticks(l.server, 5 * HZ);
    deliver(
      c,
      produced(c, 5 * HZ, (t) => ({ move: t < 290 ? 1 : 0, laser: t >= 30 && t < 40, boost: t >= 100 && t < 110, shoot: t >= 50 && t < 60 })),
    );
    ticks(l.server, 10);
    expect(ship.laser.shotsRemaining).toBe(LASER_BEAM_MAX_SHOTS);
    expect(ship.boost.cooldown).toBeLessThanOrEqual(0);
    expect(l.sim.shots).toHaveLength(0);
    expect(Math.hypot(ship.position.x - at.x, ship.position.y - at.y)).toBeLessThanOrEqual(6 * (300 / HZ));
  });

  it('what the player is still holding when the link returns applies at once', () => {
    const l = playing1();
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    ticks(l.server, 5 * HZ);
    deliver(c, produced(c, 5 * HZ, () => ({ shoot: true })));
    l.server.tick();
    expect(l.sim.shots).toHaveLength(1);
  });

  /** A packet 200 ms late: twelve commands at once, with a short tap among those the queue has to skip. */
  function lateTap(tap: Partial<PlayerInput>) {
    const l = playing1();
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    c.input();
    l.server.tick();
    ticks(l.server, 10);
    deliver(c, produced(c, 12, (t) => (t >= 2 && t < 6 ? tap : {})));
    return { l, ship: shipOf(l, c) };
  }

  it('a laser tap in a late packet still fires, once', () => {
    const { l, ship } = lateTap({ laser: true });
    ticks(l.server, 20);
    expect(ship.laser.shotsRemaining).toBe(LASER_BEAM_MAX_SHOTS - 1);
  });

  it('a boost tap in a late packet still boosts', () => {
    const { l, ship } = lateTap({ boost: true });
    // `trim` plays the skipped tap on the next tick; `catchup` plays the packet in order, two commands a tick.
    ticks(l.server, 3);
    expect(ship.boost.active).toBe(true);
  });

  it('a fire tap in a late packet still shoots, once', () => {
    const { l } = lateTap({ shoot: true });
    // Past the fire cooldown, so a repeat would show, and short of the first shot expiring.
    ticks(l.server, 30);
    expect(l.sim.shots).toHaveLength(1);
  });

  it('a press older than a quarter second is dropped even from a connection that was not starved', () => {
    const l = playing1();
    quiet(l.sim);
    const [c] = l.clients as [FakeClient];
    deliver(c, produced(c, 60, (t) => ({ laser: t < 4 })));
    ticks(l.server, 10);
    expect(shipOf(l, c).laser.shotsRemaining).toBe(LASER_BEAM_MAX_SHOTS);
  });
});

describe('late connection attempts', () => {
  const K = 'a1b2c3d4e5f60718';
  function hello(server: GameServer, n: number, token?: string, k = K): FakeClient {
    const c = new FakeClient(server);
    c.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Ada', k, n, ...(token ? { token } : {}) });
    return c;
  }

  it('an older attempt of the same client cannot take the seat from a newer one', () => {
    const server = makeServer();
    const first = hello(server, 1);
    first.send({ t: 'create', mode: 'coop', public: true });
    const token = first.last('welcome')!.token;
    const newer = hello(server, 3, token);
    const late = hello(server, 2, token);
    expect(late.closedWith?.code).toBe(4002);
    expect(late.last('welcome')).toBeUndefined();
    expect(newer.closedWith).toBeNull();
    const member = [...server.rooms.values()][0]!.members;
    expect(member).toHaveLength(1);
    expect(member[0]!.link).toBe(newer.session);
  });

  it('a later attempt, or another instance such as a reloaded tab, takes the seat over', () => {
    const server = makeServer();
    const first = hello(server, 5);
    first.send({ t: 'create', mode: 'coop', public: true });
    const token = first.last('welcome')!.token;
    const later = hello(server, 6, token);
    expect(later.last('welcome')?.resumed).toBe(true);
    const reloaded = hello(server, 1, token, '0000000000000000');
    expect(reloaded.last('welcome')?.resumed).toBe(true);
    expect(later.closedWith?.code).toBe(4002);
  });

  it('refuses malformed attempt fields', () => {
    for (const extra of [{ k: 'nope' }, { k: K, n: 0 }, { k: K, n: 1.5 }, { n: 'x', k: K }]) {
      expect(parseClientMessage(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Ada', ...extra })).ok).toBe(false);
    }
  });
});
