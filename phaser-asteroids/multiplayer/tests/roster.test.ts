import { describe, expect, it } from 'vitest';
import { createAsteroid } from '../../src/core/asteroid';
import { GameSim } from '../../src/core/game';
import { NO_INPUT } from '../../src/core/player';
import { seededRng } from '../../src/core/rng';
import { encodeInput, decodeInput } from '../../src/net/protocol';
import { ONLINE_SPAWNS, safestSpawn } from '../../src/net/server/room';
import { SnapshotEncoder, decodeSnapshot } from '../../src/net/snapshotCodec';
import { ServerClock, SnapshotBuffer, lerpAngle } from '../../src/net/client/timeline';

/** The core simulation's online additions: a roster that changes during a run, spawn choice, versus scoring. */
function arena(options: ConstructorParameters<typeof GameSim>[0] = {}): GameSim {
  const sim = new GameSim({ rng: seededRng(5), roster: 'dynamic', startCooldown: 0, ufos: false, config: { playerCount: 2 }, ...options });
  sim.spawner.spawnTimer = -1e9;
  return sim;
}

describe('GameSim dynamic roster', () => {
  it('starts empty, adds ships with their numbers and protection, and steps any number of them', () => {
    const sim = arena();
    expect(sim.players).toHaveLength(0);
    for (const n of [1, 2, 3, 4, 5, 6]) sim.addPlayer(n);
    expect(sim.players.map((p) => p.playerNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(sim.players.every((p) => p.isRespawning && p.lives === 3)).toBe(true);
    const ys = sim.players.map((p) => p.position.y);
    sim.stepAll(1 / 60, sim.players.map((_, i) => (i % 2 ? { ...NO_INPUT, move: 1 } : NO_INPUT)));
    sim.players.forEach((p, i) => expect(p.position.y !== ys[i]).toBe(i % 2 === 1));
    expect(() => sim.addPlayer(3)).toThrow('already');
  });

  it('a departed player is gone; their shots still fly but pay nobody', () => {
    const sim = arena();
    sim.addPlayer(1);
    sim.addPlayer(2);
    const rock = createAsteroid(200, 200, 20);
    sim.asteroids.push(rock);
    sim.shots.push({ position: { x: 200, y: 200 }, velocity: { x: 0, y: 0 }, radius: 5, owner: 2, alive: true });
    sim.removePlayer(2);
    const events = sim.stepAll(1 / 60, [NO_INPUT]);
    expect(rock.dying).toBe(true);
    expect(events.find((e) => e.type === 'asteroid_destroyed')).toMatchObject({ points: 0 });
    expect(sim.players.map((p) => p.score)).toEqual([0]);
    expect(sim.playerByNumber(2)).toBeNull();
  });

  it('removing the last ship still flying ends the run, and says so', () => {
    const sim = arena();
    sim.addPlayer(1);
    sim.addPlayer(2);
    sim.players[0]!.lives = 0;
    const events = sim.removePlayer(2);
    expect(sim.isGameOver).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'game_over', reason: 'all_eliminated' }));
  });

  it('versus: friendly fire pays the shooter `shipKillPoints` per life taken, never for a shield or protection', () => {
    const sim = arena({ shipKillPoints: 250, revives: false, config: { playerCount: 2, friendlyFire: true } });
    const a = sim.addPlayer(1);
    const b = sim.addPlayer(2);
    b.isRespawning = false;
    b.shieldActive = true;
    const shotAt = (): void => void sim.shots.push({ position: { ...b.position }, velocity: { x: 0, y: 0 }, radius: 5, owner: 1, alive: true });
    shotAt();
    sim.stepAll(1 / 60, []);
    expect([a.score, b.lives]).toEqual([0, 3]);
    shotAt();
    const events = sim.stepAll(1 / 60, []);
    expect([a.score, b.lives]).toEqual([250, 2]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'player_hit', player: 2, by: 1 }));
    expect(sim.reviveEligible).toBe(false);
  });

  it('finish() ends the run once, with the reason', () => {
    const sim = arena();
    sim.addPlayer(1);
    expect(sim.finish('last_ship_standing')).toContainEqual(expect.objectContaining({ type: 'game_over', reason: 'last_ship_standing' }));
    expect(sim.finish('all_eliminated')).toEqual([]);
    expect(sim.gameOverReason).toBe('last_ship_standing');
  });

  it('spawns at the online spawn point farthest from danger', () => {
    const sim = arena({ spawnPoint: (p, s) => safestSpawn(p, s) });
    // Rocks on every spawn point but the fifth.
    ONLINE_SPAWNS.forEach((spot, i) => {
      if (i !== 4) sim.asteroids.push(createAsteroid(spot.x, spot.y, 40));
    });
    const ship = sim.addPlayer(1);
    expect(ship.position).toEqual(ONLINE_SPAWNS[4]);
  });
});

describe('netcode building blocks', () => {
  it('input encoding survives the round trip exactly as the server applies it', () => {
    const inputs = [
      NO_INPUT,
      { ...NO_INPUT, rotate: -0.33333, move: 1, shoot: true },
      { ...NO_INPUT, laser: true, boost: true },
      { ...NO_INPUT, move: 0.5, steer: { heading: 271.456, mode: 'assist' as const } },
    ];
    for (const input of inputs) {
      const once = decodeInput(encodeInput(input))!;
      expect(decodeInput(encodeInput(once))).toEqual(once);
      expect(once.shoot).toBe(input.shoot);
    }
  });

  it('a snapshot decodes back to the simulation it was taken from', () => {
    const sim = arena();
    sim.addPlayer(1);
    sim.asteroids.push(createAsteroid(321.26, 98.04, 40, 'armored'));
    sim.spawnUfo('small', 600, 300);
    const encoder = new SnapshotEncoder();
    const world = encoder.encodeWorld(sim, () => 3, []);
    const snap = decodeSnapshot({ t: 'snap', tick: 10, round: 1, ack: 4, me: sim.players[0]!, ...JSON.parse(JSON.stringify(world)) });
    expect(snap.asteroids[0]).toMatchObject({ x: 321.3, y: 98, radius: 40, archetype: 'armored', hitPoints: 2 });
    expect(snap.ufos[0]).toMatchObject({ x: 600, y: 300, type: 'small' });
    expect(snap.ships[0]).toMatchObject({ playerNumber: 1, color: 3, lives: 3 });
    // Ids are stable for the life of an object.
    expect(encoder.encodeWorld(sim, () => 3, []).ast[0]![0]).toBe(world.ast[0]![0]);
  });

  it('interpolates between the two snapshots around the render tick, and angles the short way round', () => {
    const buffer = new SnapshotBuffer();
    const at = (tick: number) => decodeSnapshot({ t: 'snap', tick, round: 1, ack: 0, me: null, over: false, time: 0, ships: [], ast: [], shots: [], ufos: [], ushots: [], pups: [], lasers: [], pfx: [], vfx: [], lfx: [], shake: 0, slow: 0, combo: [0], ev: [] });
    for (const t of [10, 12, 14]) buffer.push(at(t));
    buffer.push(at(12)); // out of order: ignored
    expect(buffer.bracket(13)).toMatchObject({ from: { tick: 12 }, to: { tick: 14 }, alpha: 0.5 });
    expect(buffer.bracket(99)).toMatchObject({ from: { tick: 14 }, alpha: 0 });
    expect(lerpAngle(350, 10, 0.5)).toBeCloseTo(0, 9);
    expect(lerpAngle(10, 350, 0.25)).toBeCloseTo(5, 9);
  });

  it('the server clock follows the least-delayed snapshots', () => {
    const clock = new ServerClock();
    clock.observe(100, 1000); // offset 40
    clock.observe(103, 1100); // 97: a late packet, barely moves the estimate
    expect(clock.serverTick(1000)).toBeCloseTo(100, 0);
    clock.observe(110, 1100); // offset 44: a faster packet, taken at once
    expect(clock.serverTick(1100)).toBeCloseTo(110, 6);
  });
});
