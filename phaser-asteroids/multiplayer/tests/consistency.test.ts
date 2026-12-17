import { describe, expect, it } from 'vitest';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { Predictor } from '../../src/net/client/prediction';
import { SNAPSHOT_EVERY_TICKS, decodeInput, encodeInput } from '../../src/net/protocol';
import { decodeSnapshot } from '../../src/net/snapshotCodec';
import { makeServer, playing, quiet, shipOf, ticks, worldPart } from './harness';

/** A different, changing control pattern per client, so every ship does something of its own. */
function pattern(client: number, tick: number): PlayerInput {
  const phase = Math.floor(tick / 20) % 4;
  return {
    ...NO_INPUT,
    rotate: [1, -1, 0.5, 0][(client + phase) % 4] as number,
    move: phase === 3 ? -1 : 1,
    shoot: (tick + client) % 3 === 0,
    boost: client === 2 && tick === 30,
    laser: client === 3 && tick === 45,
  };
}

describe('multiplayer state consistency', () => {
  it('every client receives the same world in every snapshot, and it is the server simulation', () => {
    const l = playing(4, 'coop');
    const { clients, server, room } = l;
    const start = clients.map((c) => c.frames.length);

    for (let t = 0; t < 180; t++) {
      clients.forEach((c, i) => c.input(pattern(i, t)));
      server.tick();
      const sim = room.sim;
      if (!sim || room.tickCount % SNAPSHOT_EVERY_TICKS !== 0) continue;
      // The last frame each client received is this tick's snapshot.
      const frames = clients.map((c) => c.frames[c.frames.length - 1] as string);
      for (const frame of frames) expect(worldPart(frame)).toBe(worldPart(frames[0] as string));
      const snap = decodeSnapshot(clients[0]!.lastSnap());
      expect(snap.tick).toBe(room.tickCount);
      expect(snap.ships.map((s) => s.playerNumber)).toEqual(sim.players.map((p) => p.playerNumber));
      sim.players.forEach((p, i) => {
        const s = snap.ships[i]!;
        expect(s.x).toBeCloseTo(p.position.x, 1);
        expect(s.y).toBeCloseTo(p.position.y, 1);
        expect(s.lives).toBe(p.lives);
        expect(s.score).toBe(p.score);
      });
      expect(snap.asteroids).toHaveLength(sim.asteroids.filter((a) => a.alive).length);
      expect(snap.shots).toHaveLength(sim.shots.filter((s) => s.alive).length);
    }
    // ~90 snapshots each.
    clients.forEach((c, i) => expect(c.frames.length - (start[i] as number)).toBeGreaterThanOrEqual(85));
  });

  it("each client's `me` is exactly its own ship, never anyone else's", () => {
    const l = playing(4, 'coop');
    l.clients.forEach((c, i) => c.input(pattern(i, 0)));
    ticks(l.server, SNAPSHOT_EVERY_TICKS * 2);
    // Compare at a tick that just sent a snapshot.
    while (l.room.tickCount % SNAPSHOT_EVERY_TICKS !== 0) l.server.tick();
    for (const client of l.clients) {
      const me = client.lastSnap().me;
      const ship = shipOf(l, client);
      expect(me?.playerNumber).toBe(ship.playerNumber);
      expect(me?.position).toEqual(ship.position);
      expect(me?.rotation).toBe(ship.rotation);
    }
    expect(new Set(l.clients.map((c) => c.lastSnap().me?.playerNumber)).size).toBe(4);
  });

  it('applies exactly one input per tick per player, in sequence order, and acknowledges it (trim)', () => {
    const l = playing(2, 'coop', makeServer({ inputPolicy: 'trim' }));
    const [a, b] = l.clients as [typeof l.clients[0], typeof l.clients[0]];
    for (let t = 0; t < 10; t++) {
      a.input({ move: 1 });
      b.input({ move: 1 });
      l.server.tick();
    }
    ticks(l.server, SNAPSHOT_EVERY_TICKS);
    expect(a.lastSnap().ack).toBe(9);
    // A burst of 4 commands in one message is applied over the next 4 ticks, not at once.
    a.send({ t: 'in', s: 10, c: [encodeInput({ ...NO_INPUT, move: 1 }), encodeInput({ ...NO_INPUT, move: 1 }), encodeInput({ ...NO_INPUT, move: 1 }), encodeInput({ ...NO_INPUT, move: 1 })] });
    const member = l.room.members.find((m) => m.id === a.id)!;
    l.server.tick();
    expect(member.ack).toBe(10);
    ticks(l.server, 3);
    expect(member.ack).toBe(13);
  });

  it("client-side prediction replays to the server's state with no correction when nothing interferes", () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const client = l.clients[0]!;
    const predictor = new Predictor();
    ticks(l.server, SNAPSHOT_EVERY_TICKS);
    predictor.reconcile(client.lastSnap().me, client.lastSnap().ack);
    let lastSnapCount = client.snaps().length;
    for (let t = 0; t < 240; t++) {
      // What the client would read from its controls, exactly as the wire carries it.
      const input = decodeInput(encodeInput(pattern(1, t)))!;
      const seq = client.input(input);
      predictor.applyLocal(seq, input);
      l.server.tick();
      if (client.snaps().length !== lastSnapCount) {
        lastSnapCount = client.snaps().length;
        const snap = client.lastSnap();
        predictor.reconcile(snap.me, snap.ack);
      }
    }
    const ship = shipOf(l, client);
    expect(predictor.state?.position.x).toBeCloseTo(ship.position.x, 6);
    expect(predictor.state?.position.y).toBeCloseTo(ship.position.y, 6);
    expect(predictor.corrections).toBe(0);
  });
});
