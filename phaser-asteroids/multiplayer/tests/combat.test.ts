import { describe, expect, it } from 'vitest';
import type { SimEvent } from '../../src/core/game';
import { LAST_STANDING_BONUS, SHIP_KILL_POINTS } from '../../src/net/server/room';
import { decodeSnapshot } from '../../src/net/snapshotCodec';
import { playing, quiet, rockAt, shipOf, ticks, tickUntil, type FakeClient } from './harness';

const eventsOf = (client: FakeClient): SimEvent[] => client.snaps().flatMap((s) => s.ev);

/** Holds `client`'s trigger for `n` ticks. */
function fire(server: Parameters<typeof ticks>[0], client: FakeClient, n: number): void {
  for (let i = 0; i < n; i++) {
    client.input({ shoot: true });
    server.tick();
  }
}

describe('multiplayer combat', () => {
  it("a player's shot destroys an asteroid, the kill is paid to that player, and every client sees it", () => {
    const l = playing(3, 'coop');
    quiet(l.sim);
    const [a] = l.clients as [FakeClient];
    const ship = shipOf(l, a);
    const rock = rockAt(l.sim, ship.position.x, ship.position.y + 120);
    fire(l.server, a, 24);
    ticks(l.server, 4);
    expect(rock.dying || !rock.alive).toBe(true);
    expect(ship.score).toBeGreaterThan(0);
    for (const client of l.clients) {
      const kills = eventsOf(client).filter((e) => e.type === 'asteroid_destroyed');
      expect(kills).toHaveLength(1);
      expect(kills[0]).toMatchObject({ player: ship.playerNumber });
      const me = decodeSnapshot(client.lastSnap()).ships.find((s) => s.playerNumber === ship.playerNumber);
      expect(me?.score).toBe(ship.score);
    }
  });

  it('a ship hit by an asteroid loses a life, respawns protected, and everyone sees the new lives count', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [, b] = l.clients as [FakeClient, FakeClient];
    const ship = shipOf(l, b);
    ship.isRespawning = false;
    rockAt(l.sim, ship.position.x, ship.position.y);
    ticks(l.server, 2);
    expect(ship.lives).toBe(2);
    expect(ship.isRespawning).toBe(true);
    for (const client of l.clients) {
      expect(eventsOf(client)).toContainEqual(expect.objectContaining({ type: 'player_hit', player: ship.playerNumber, source: 'asteroid', livesLeft: 2 }));
      expect(decodeSnapshot(client.lastSnap()).ships.find((s) => s.playerNumber === ship.playerNumber)?.lives).toBe(2);
    }
  });

  it('co-op: shots pass through teammates', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const shooter = shipOf(l, a);
    const mate = shipOf(l, b);
    mate.isRespawning = false;
    mate.position = { x: shooter.position.x, y: shooter.position.y + 100 };
    fire(l.server, a, 24);
    expect(mate.lives).toBe(3);
    expect(eventsOf(a).some((e) => e.type === 'player_hit')).toBe(false);
  });

  it('versus: a shot costs the target a life and pays the shooter, with the kill credited in the feed', () => {
    const l = playing(3, 'versus');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const shooter = shipOf(l, a);
    const target = shipOf(l, b);
    target.isRespawning = false;
    target.position = { x: shooter.position.x, y: shooter.position.y + 100 };
    fire(l.server, a, 18);
    expect(target.lives).toBe(2);
    expect(shooter.score).toBe(SHIP_KILL_POINTS);
    for (const client of l.clients) {
      expect(eventsOf(client)).toContainEqual(
        expect.objectContaining({ type: 'player_hit', player: target.playerNumber, by: shooter.playerNumber, source: 'friendly_shot' }),
      );
    }
  });

  it('versus: the last ship standing wins the round, earns the bonus, and the next round starts fresh by itself', () => {
    const l = playing(2, 'versus');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const shooter = shipOf(l, a);
    const target = shipOf(l, b);
    target.isRespawning = false;
    target.lives = 1;
    target.position = { x: shooter.position.x, y: shooter.position.y + 100 };
    fire(l.server, a, 18);
    expect(l.room.phase).toBe('results');
    const result = l.room.lastResult!;
    expect(result.reason).toBe('last_ship_standing');
    expect(result.winnerId).toBe(a.id);
    expect(result.standings[0]).toMatchObject({ id: a.id, score: SHIP_KILL_POINTS + LAST_STANDING_BONUS, survived: true });
    expect(result.standings[1]).toMatchObject({ id: b.id, survived: false });
    // Both clients hear the result.
    for (const client of l.clients) {
      expect(client.last('room')?.room.phase).toBe('results');
      expect(client.last('room')?.room.members.find((m) => m.id === a.id)?.wins).toBe(1);
      expect(client.lastSnap().over).toBe(true);
    }
    tickUntil(l.server, () => l.room.phase === 'playing' && l.room.round === 2);
    const next = l.room.sim!;
    expect(next).not.toBe(l.sim);
    expect(next.players.map((p) => [p.lives, p.score])).toEqual([[3, 0], [3, 0]]);
  });

  it('co-op: the round ends when every ship is out, and the best score wins it', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const first = shipOf(l, a);
    const second = shipOf(l, b);
    first.score = 900;
    second.score = 100;
    for (const ship of [first, second]) {
      ship.isRespawning = false;
      ship.lives = 1;
      rockAt(l.sim, ship.position.x, ship.position.y);
    }
    ticks(l.server, 2);
    expect(l.room.phase).toBe('results');
    expect(l.room.lastResult).toMatchObject({ reason: 'all_eliminated', winnerId: a.id });
    expect(eventsOf(b).filter((e) => e.type === 'game_over')).toHaveLength(1);
  });
});
