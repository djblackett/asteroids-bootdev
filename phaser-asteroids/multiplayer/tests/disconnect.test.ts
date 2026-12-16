import { describe, expect, it } from 'vitest';
import { decodeSnapshot } from '../../src/net/snapshotCodec';
import { FakeClient, lobby, playing, quiet, shipOf, ticks, tickUntil } from './harness';

const GRACE = 120;

describe('multiplayer disconnection', () => {
  it('a dropped player keeps their seat and ship (drifting, uncontrolled) and everyone is told', () => {
    const l = playing(3, 'coop');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const ship = shipOf(l, b);
    for (let i = 0; i < 6; i++) b.input({ move: 1 });
    b.drop();
    const at = { ...ship.position };
    ticks(l.server, 30);
    // No input is applied to a disconnected ship: it does not keep flying on the last command.
    expect(ship.position).toEqual(at);
    expect(l.sim.players).toContain(ship);
    expect(a.last('room')?.room.members.find((m) => m.id === b.id)).toMatchObject({ connected: false, ship: ship.playerNumber });
    expect(decodeSnapshot(a.lastSnap()).ships.some((s) => s.playerNumber === ship.playerNumber)).toBe(true);
  });

  it('resuming with the token within the grace period gets the same seat, ship and score back', () => {
    const l = playing(3, 'coop');
    const [, b] = l.clients as [FakeClient, FakeClient];
    const token = b.last('welcome')!.token;
    const ship = shipOf(l, b);
    ship.score = 1234;
    b.drop();
    ticks(l.server, GRACE - 10);
    const back = new FakeClient(l.server);
    const welcome = back.hello('Whoever', token);
    expect(welcome).toMatchObject({ resumed: true, id: b.id, name: 'Bix' });
    ticks(l.server, 2);
    expect(back.lastSnap().me).toMatchObject({ playerNumber: ship.playerNumber, score: 1234 });
    expect(l.room.members.find((m) => m.id === b.id)?.connected).toBe(true);
    // And they drive it again.
    const x = ship.position.y;
    for (let i = 0; i < 10; i++) {
      back.input({ move: 1 });
      l.server.tick();
    }
    expect(ship.position.y).not.toBe(x);
    ticks(l.server, GRACE * 2);
    expect(l.room.members).toHaveLength(3);
  });

  it('after the grace period the member and their ship are removed, and the others see it', () => {
    const l = playing(3, 'coop');
    const [a, , c] = l.clients as [FakeClient, FakeClient, FakeClient];
    const ship = shipOf(l, c);
    c.drop();
    ticks(l.server, GRACE + 2);
    expect(l.room.members.map((m) => m.id)).not.toContain(c.id);
    expect(l.sim.players).not.toContain(ship);
    expect(a.last('room')?.room.members).toHaveLength(2);
    expect(decodeSnapshot(a.lastSnap()).ships.map((s) => s.playerNumber)).not.toContain(ship.playerNumber);
    // The seat is gone: the old token starts a fresh identity.
    const late = new FakeClient(l.server);
    const welcome = late.hello('Cyd', c.last('welcome')!.token);
    expect(welcome.resumed).toBe(false);
    expect(late.errors()).toContain('resume_failed');
  });

  it('a new connection with the token takes the seat over from a live one (a reloaded tab), and the old one is closed', () => {
    const l = playing(2, 'coop');
    const [, b] = l.clients as [FakeClient, FakeClient];
    const again = new FakeClient(l.server);
    expect(again.hello('Bix', b.last('welcome')!.token).resumed).toBe(true);
    expect(b.closedWith?.code).toBe(4002);
    ticks(l.server, 2);
    expect(again.lastSnap().me?.playerNumber).toBe(shipOf(l, b).playerNumber);
  });

  it('the host leaving passes the host role on; the last member leaving closes the room', () => {
    const l = lobby(3);
    const [a, b, c] = l.clients as [FakeClient, FakeClient, FakeClient];
    expect(l.room.isHost(l.room.members[0]!)).toBe(true);
    a.send({ t: 'leave' });
    expect(a.last('left')?.reason).toBe('left');
    ticks(l.server, 1);
    expect(b.last('room')?.room.members.find((m) => m.host)?.id).toBe(b.id);
    // A disconnected host is passed over too, while they are away.
    b.drop();
    ticks(l.server, 1);
    expect(c.last('room')?.room.members.find((m) => m.host)?.id).toBe(c.id);
    c.send({ t: 'start' });
    expect(c.errors()).not.toContain('not_host');
    c.send({ t: 'leave' });
    ticks(l.server, GRACE + 2);
    expect(l.server.rooms.size).toBe(0);
    expect(l.server.stats().players).toBe(0);
  });

  it('a co-op round whose only player leaves ends; a versus round with one ship left ends with that ship winning', () => {
    const coop = playing(1, 'coop');
    coop.clients[0]!.send({ t: 'leave' });
    expect(coop.server.rooms.size).toBe(0);

    const vs = playing(2, 'versus');
    const [a, b] = vs.clients as [FakeClient, FakeClient];
    b.send({ t: 'leave' });
    ticks(vs.server, 1);
    expect(vs.room.phase).toBe('results');
    expect(vs.room.lastResult?.winnerId).toBe(a.id);
  });

  it('everyone dropping empties and closes the room once the grace runs out', () => {
    const l = playing(4, 'coop');
    for (const c of l.clients) c.drop();
    ticks(l.server, GRACE - 1);
    expect(l.server.rooms.size).toBe(1);
    tickUntil(l.server, () => l.server.rooms.size === 0, 10);
    expect(l.server.sessions.size).toBe(0);
  });
});

describe('multiplayer rooms', () => {
  it('lists public rooms that have space, and joins by code', () => {
    const l = lobby(2, 'versus');
    const visitor = new FakeClient(l.server);
    visitor.hello('Vic');
    visitor.send({ t: 'list' });
    expect(visitor.last('rooms')?.rooms).toEqual([{ code: l.code, mode: 'versus', phase: 'lobby', players: 2, maxPlayers: 8, host: 'Ada' }]);
    const privateHost = new FakeClient(l.server);
    privateHost.hello('Pat');
    privateHost.send({ t: 'create', mode: 'coop', public: false });
    visitor.send({ t: 'list' });
    expect(visitor.last('rooms')?.rooms.map((r) => r.code)).toEqual([l.code]);
    // A private room is joined by its code.
    visitor.send({ t: 'join', code: privateHost.last('room')!.room.code });
    expect(visitor.last('room')?.room.members.map((m) => m.name)).toEqual(['Pat', 'Vic']);
  });

  it('gives every member a unique colour and identity, and refuses a ninth player', () => {
    const l = lobby(8);
    const info = l.clients[7]!.last('room')!.room;
    ticks(l.server, 1);
    const members = l.clients[0]!.last('room')!.room.members;
    expect(new Set(members.map((m) => m.color)).size).toBe(8);
    expect(new Set(members.map((m) => m.id)).size).toBe(8);
    expect(info.members).toHaveLength(8);
    const ninth = new FakeClient(l.server);
    ninth.hello('Nia');
    ninth.send({ t: 'join', code: l.code });
    expect(ninth.errors()).toContain('room_full');
  });

  it('only the host starts or changes the mode, and only in the lobby', () => {
    const l = lobby(2);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    b.send({ t: 'start' });
    b.send({ t: 'mode', mode: 'versus' });
    expect(b.errors()).toEqual(['not_host', 'not_host']);
    a.send({ t: 'mode', mode: 'versus' });
    expect(l.room.mode).toBe('versus');
    a.send({ t: 'start' });
    tickUntil(l.server, () => l.room.phase === 'playing');
    a.send({ t: 'mode', mode: 'coop' });
    expect(a.errors()).toContain('wrong_phase');
    expect(l.room.mode).toBe('versus');
  });
});
