import { describe, expect, it } from 'vitest';
import { createAsteroid } from '../../src/core/asteroid';
import { decodeSnapshot, type DecodedSnapshot } from '../../src/net/snapshotCodec';
import { FakeClient, playing, quiet, shipOf, ticks } from './harness';

const decoded = (client: FakeClient): DecodedSnapshot[] => client.snaps().map(decodeSnapshot);

/**
 * Over a sequence of snapshots: for each entity id, the snapshot indexes it appeared in. An id that disappears and comes back, or
 * that two entities share, would show up here as a gap.
 */
function presence(snaps: DecodedSnapshot[], pick: (s: DecodedSnapshot) => Array<{ id: number }>): Map<number, number[]> {
  const seen = new Map<number, number[]>();
  snaps.forEach((s, i) => {
    const ids = pick(s).map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) seen.set(id, [...(seen.get(id) ?? []), i]);
  });
  return seen;
}

const contiguous = (indexes: number[]): boolean => indexes.every((v, i) => i === 0 || v === (indexes[i - 1] as number) + 1);

describe('multiplayer entity lifecycle', () => {
  it('a shot asteroid splits: the parent id goes away for good and the children arrive with new ids', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [a] = l.clients as [FakeClient];
    const ship = shipOf(l, a);
    const parent = createAsteroid(ship.position.x, ship.position.y + 160, 60, 'standard', { x: 20, y: 0 });
    l.sim.asteroids.push(parent);
    ticks(l.server, 2);
    const parentId = decodeSnapshot(a.lastSnap()).asteroids[0]?.id as number;
    expect(parentId).toBeGreaterThan(0);
    const before = a.snaps().length;
    for (let i = 0; i < 40; i++) {
      a.input({ shoot: i < 8 });
      l.server.tick();
    }
    const after = decoded(a).slice(before);
    const ids = presence(after, (s) => s.asteroids);
    // The parent is seen dying, then never again.
    expect(after.some((s) => s.asteroids.some((r) => r.id === parentId && r.dying))).toBe(true);
    expect(after[after.length - 1]?.asteroids.some((r) => r.id === parentId)).toBe(false);
    expect(contiguous(ids.get(parentId) ?? [])).toBe(true);
    // Two children of radius 40 with ids that never existed before.
    const children = after[after.length - 1]?.asteroids.filter((r) => r.id !== parentId) ?? [];
    expect(children.map((c) => c.radius).sort()).toEqual([40, 40]);
    for (const child of children) expect(child.id).toBeGreaterThan(parentId);
  });

  it('a shot exists from the trigger pull until it leaves the field, with one id that is never reused', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [a] = l.clients as [FakeClient];
    const before = a.snaps().length;
    a.input({ shoot: true });
    for (let i = 0; i < 120; i++) {
      a.input({});
      l.server.tick();
    }
    const after = decoded(a).slice(before);
    const shots = presence(after, (s) => s.shots);
    expect(shots.size).toBe(1);
    const [id, seenIn] = [...shots.entries()][0] as [number, number[]];
    expect(contiguous(seenIn)).toBe(true);
    expect(after[after.length - 1]?.shots).toHaveLength(0);
    // It moved in a straight line at shot speed (down: the ship faces down after spawning).
    const first = after[seenIn[0] as number]?.shots.find((s) => s.id === id);
    const later = after[seenIn[3] as number]?.shots.find((s) => s.id === id);
    expect((later?.y ?? 0) - (first?.y ?? 0)).toBeCloseTo((3 * 2 * 500) / 60, 0);
  });

  it('a UFO: appears, is shot down (paid, feed event), drops a power-up that another player collects', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const shooter = shipOf(l, a);
    const collector = shipOf(l, b);
    const ufo = l.sim.spawnUfo('large', shooter.position.x, shooter.position.y + 150);
    ufo.shootTimer = 1e9;
    ufo.movementTimer = -1e9;
    ufo.targetVelocity = { x: 0, y: 0 };
    ufo.velocity = { x: 0, y: 0 };
    ticks(l.server, 2);
    expect(decodeSnapshot(b.lastSnap()).ufos).toHaveLength(1);
    for (let i = 0; i < 24; i++) {
      a.input({ shoot: true });
      l.server.tick();
    }
    ticks(l.server, 2);
    const seen = decodeSnapshot(b.lastSnap());
    expect(seen.ufos).toHaveLength(0);
    expect(shooter.score).toBeGreaterThan(0);
    expect(b.snaps().flatMap((s) => s.ev)).toContainEqual(expect.objectContaining({ type: 'ufo_destroyed', player: shooter.playerNumber }));
    expect(seen.powerups).toHaveLength(1);

    const drop = l.sim.powerups[0]!;
    drop.velocity = { x: 0, y: 0 };
    collector.position = { x: drop.position.x, y: drop.position.y };
    ticks(l.server, 2);
    expect(decodeSnapshot(a.lastSnap()).powerups).toHaveLength(0);
    expect(a.snaps().flatMap((s) => s.ev)).toContainEqual(expect.objectContaining({ type: 'powerup_collected', player: collector.playerNumber }));
  });

  it('a new round starts a new world: fresh ids, the round number in every snapshot, and every ship back', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    // Somebody flies: rounds follow each other only while somebody plays (see room.ts, `played`).
    l.clients[0]!.input({ move: 1 });
    ticks(l.server, 4);
    const firstRound = l.clients[0]!.lastSnap();
    expect(firstRound.round).toBe(1);
    for (const ship of l.sim.players) {
      ship.isRespawning = false;
      ship.lives = 1;
      l.sim.asteroids.push(createAsteroid(ship.position.x, ship.position.y, 20));
    }
    ticks(l.server, 2);
    expect(l.room.phase).toBe('results');
    for (let i = 0; i < 60 && l.room.phase !== 'playing'; i++) l.server.tick();
    ticks(l.server, 4);
    const next = l.clients[1]!.lastSnap();
    expect(next.round).toBe(2);
    expect(next.over).toBe(false);
    expect(next.ships.map((s) => s[5])).toEqual([3, 3]);
  });

  it('co-op: a player who joins mid-round flies at once; versus: they watch until the next round', () => {
    for (const mode of ['coop', 'versus'] as const) {
      const l = playing(2, mode);
      const late = new FakeClient(l.server);
      late.hello('Late');
      late.send({ t: 'join', code: l.code });
      ticks(l.server, 2);
      const me = late.lastSnap().me;
      if (mode === 'coop') {
        expect(me?.lives).toBe(3);
        expect(l.sim.players).toHaveLength(3);
      } else {
        expect(me).toBeNull();
        expect(l.sim.players).toHaveLength(2);
        // But they see the round.
        expect(late.lastSnap().ships).toHaveLength(2);
      }
    }
  });
});
