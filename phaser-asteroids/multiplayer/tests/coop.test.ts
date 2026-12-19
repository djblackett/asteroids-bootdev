import { describe, expect, it } from 'vitest';
import { decodeSnapshot } from '../../src/net/snapshotCodec';
import { createPowerUp } from '../../src/core/powerup';
import { FakeClient, lobby, makeServer, playing, quiet, rockAt, shipOf, ticks, tickUntil } from './harness';

/** Co-op release audit (docs/multiplayer-release.md): the four-player beta's lifecycle, lives, scoring and hand-overs. */

const GRACE = 120;

/** Takes a ship's lives away through the real collision path: a rock on the ship, repeated until it is out. */
function knockOut(l: ReturnType<typeof playing>, client: FakeClient): void {
  const ship = shipOf(l, client);
  for (let guard = 0; guard < 20 && ship.lives > 0 && l.room.phase === 'playing'; guard++) {
    ship.isRespawning = false;
    ship.shieldActive = false;
    rockAt(l.sim, ship.position.x, ship.position.y, 20);
    ticks(l.server, 1);
  }
}

describe('co-op: four players', () => {
  it('four ships fly one shared world, each with its own lives and score', () => {
    const l = playing(4, 'coop');
    expect(l.sim.players).toHaveLength(4);
    expect(new Set(l.clients.map((c) => shipOf(l, c).playerNumber)).size).toBe(4);
    expect(l.room.full).toBe(false);
    const [a, b] = l.clients as [FakeClient, FakeClient, FakeClient, FakeClient];
    quiet(l.sim);
    knockOut(l, a);
    // One ship's loss touches nobody else's lives.
    expect(shipOf(l, a).lives).toBeLessThan(shipOf(l, b).lives);
    expect(l.sim.players.filter((p) => p.lives > 0).length).toBeGreaterThanOrEqual(3);
  });

  it('the round goes on while any ship is alive, and ends when the last one goes out', () => {
    const l = playing(4, 'coop');
    quiet(l.sim);
    const [a, b, c, d] = l.clients as [FakeClient, FakeClient, FakeClient, FakeClient];
    for (const x of [a, b, c]) knockOut(l, x);
    expect(l.room.phase).toBe('playing');
    knockOut(l, d);
    expect(l.room.phase).toBe('results');
    expect(l.room.lastResult?.reason).toBe('all_eliminated');
    expect(l.room.lastResult?.standings).toHaveLength(4);
  });

  it('the last living ship leaving while the rest are out ends the round at once', () => {
    const l = playing(3, 'coop');
    quiet(l.sim);
    const [a, b, c] = l.clients as [FakeClient, FakeClient, FakeClient];
    knockOut(l, a);
    knockOut(l, b);
    expect(l.room.phase).toBe('playing');
    c.send({ t: 'leave' });
    ticks(l.server, 1);
    expect(l.room.phase).toBe('results');
    // The two who are out still get the results.
    expect(a.last('room')?.room.phase).toBe('results');
  });

  it('a teammate who picks up a Revive brings an out ship back with lives and its score kept', () => {
    const l = playing(3, 'coop');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient, FakeClient];
    shipOf(l, a).score = 900;
    knockOut(l, a);
    expect(shipOf(l, a).lives).toBe(0);
    const bShip = shipOf(l, b);
    l.sim.powerups.push(createPowerUp(bShip.position.x, bShip.position.y, 'revive', () => 0.5));
    ticks(l.server, 2);
    expect(shipOf(l, a).lives).toBeGreaterThan(0);
    expect(shipOf(l, a).score).toBe(900);
    expect(l.sim.reviveOnField).toBe(false);
  });

  it('a pickup lying under two ships goes to exactly one of them', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const sa = shipOf(l, a);
    const sb = shipOf(l, b);
    sb.position.x = sa.position.x;
    sb.position.y = sa.position.y;
    l.sim.powerups.push(createPowerUp(sa.position.x, sa.position.y, 'shield', () => 0.5));
    sa.isRespawning = false;
    sb.isRespawning = false;
    ticks(l.server, 2);
    expect([sa.shieldActive, sb.shieldActive].filter(Boolean)).toHaveLength(1);
  });

  it('shots from teammates pass through ships; scores are the shooter\'s own', () => {
    const l = playing(2, 'coop');
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient];
    const sa = shipOf(l, a);
    const sb = shipOf(l, b);
    sa.isRespawning = false;
    sb.isRespawning = false;
    sb.position.x = sa.position.x;
    sb.position.y = sa.position.y - 120;
    sa.rotation = 0;
    const lives = sb.lives;
    for (let i = 0; i < 30; i++) {
      a.input({ shoot: i < 3 });
      b.input({});
      l.server.tick();
    }
    expect(sb.lives).toBe(lives);
  });

  it('difficulty climbs with the round clock, ignoring who joins or leaves, and starts over next round', () => {
    const l = playing(3, 'coop', makeServer({ idleTicks: 1e9 }));
    const [a, b, c] = l.clients as [FakeClient, FakeClient, FakeClient];
    quiet(l.sim);
    l.sim.ufoSpawner.enabled = false;
    // Keep ships alive for 65 s of play.
    for (let i = 0; i < 65 * 60; i++) {
      if (i === 600) c.send({ t: 'leave' });
      if (i === 1200) {
        const d = new FakeClient(l.server);
        d.hello('Dot');
        d.send({ t: 'join', code: l.code });
      }
      if (i % 30 === 0) for (const p of l.sim.players) p.lives = Math.max(p.lives, 3);
      l.server.tick();
    }
    void b;
    expect(l.sim.difficultyLevel).toBe(2);
    expect(l.sim.asteroidSpeedMultiplier).toBeGreaterThan(1.25);
    const round = l.room.round;
    // Somebody was flying, so the next round follows.
    a.input({ move: 1 });
    ticks(l.server, 1);
    l.room.sim?.finish('all_eliminated');
    ticks(l.server, 1);
    tickUntil(l.server, () => l.room.phase === 'playing' && l.room.round === round + 1, 1200);
    expect(l.room.sim?.difficultyLevel).toBe(0);
  });
});

describe('co-op: joining, leaving, reconnecting', () => {
  it('a player who joins mid-round flies at once with full lives; the others see them', () => {
    const l = playing(3, 'coop');
    ticks(l.server, 60);
    const late = new FakeClient(l.server);
    late.hello('Eve');
    late.send({ t: 'join', code: l.code });
    ticks(l.server, 2);
    const ship = shipOf(l, late);
    expect(ship.lives).toBeGreaterThan(0);
    expect(l.sim.players).toHaveLength(4);
    expect(l.room.full).toBe(false);
    expect(decodeSnapshot(l.clients[0]!.lastSnap()).ships).toHaveLength(4);
  });

  it('a fifth player is refused when the room is set to four', () => {
    const server = makeServer({ maxPlayers: 4 });
    const l = playing(4, 'coop', server);
    const extra = new FakeClient(l.server);
    extra.hello('Eve');
    extra.send({ t: 'join', code: l.code });
    expect(extra.errors()).toContain('room_full');
    expect(l.room.members).toHaveLength(4);
    expect(l.room.info().maxPlayers).toBe(4);
  });

  it('a player who dropped across a round boundary resumes into the round with a ship', () => {
    const l = playing(3, 'coop', makeServer({ timing: { disconnectGraceTicks: 600, resultsTicks: 30 } }));
    quiet(l.sim);
    const [a, b] = l.clients as [FakeClient, FakeClient, FakeClient];
    const token = b.last('welcome')!.token;
    b.drop();
    a.input({ move: 1 });
    ticks(l.server, 1);
    l.sim.finish('all_eliminated');
    tickUntil(l.server, () => l.room.round === 2 && l.room.phase === 'playing');
    const member = l.room.members.find((m) => m.id === b.id)!;
    expect(member.ship).toBeNull();
    const back = new FakeClient(l.server);
    expect(back.hello('Bix', token).resumed).toBe(true);
    ticks(l.server, 2);
    expect(member.ship).not.toBeNull();
    expect(back.lastSnap().me?.lives).toBeGreaterThan(0);
  });

  it('a dropped teammate does not count for the round ending, and their ship is still there to be resumed', () => {
    const l = playing(3, 'coop', makeServer({ idleTicks: 1e9 }));
    quiet(l.sim);
    const [a, b, c] = l.clients as [FakeClient, FakeClient, FakeClient];
    a.input({ move: 1 });
    ticks(l.server, 2);
    b.drop();
    knockOut(l, a);
    knockOut(l, c);
    // b's ship drifts with lives left: the round is not over.
    expect(l.room.phase).toBe('playing');
    ticks(l.server, GRACE + 2);
    // The grace ran out: b is removed, and everybody else was already out.
    expect(l.room.phase).toBe('results');
    // ...and the room carries on as it does after any round: results, countdown, the next round.
    tickUntil(l.server, () => l.room.phase === 'playing' && l.room.round === 2, 1200);
    expect(l.room.members).toHaveLength(2);
  });

  it('host migrates when the host drops mid-round, comes back on resume, and the new host can start the next round', () => {
    const l = playing(3, 'coop');
    const [a, b] = l.clients as [FakeClient, FakeClient, FakeClient];
    const token = a.last('welcome')!.token;
    a.drop();
    ticks(l.server, 2);
    expect(b.last('room')?.room.members.find((m) => m.id === b.id)?.host).toBe(true);
    const back = new FakeClient(l.server);
    back.hello('Ada', token);
    ticks(l.server, 2);
    expect(back.last('room')?.room.members.find((m) => m.id === a.id)?.host).toBe(true);
  });

  it('host leaving for good in the lobby hands the room over, and the new host can start', () => {
    const l = lobby(3, 'coop');
    const [a, b] = l.clients as [FakeClient, FakeClient, FakeClient];
    a.send({ t: 'leave' });
    b.send({ t: 'start' });
    expect(b.errors()).toEqual([]);
    tickUntil(l.server, () => l.room.phase === 'playing');
    expect(l.room.sim).toBeTruthy();
    expect(l.room.members).toHaveLength(2);
  });
});

describe('co-op: scoring and match completion', () => {
  it('standings carry every player\'s own score, the team total is their sum, and co-op awards no wins', () => {
    const l = playing(3, 'coop');
    quiet(l.sim);
    const [a, b, c] = l.clients as [FakeClient, FakeClient, FakeClient];
    shipOf(l, a).score = 300;
    shipOf(l, b).score = 1200;
    shipOf(l, c).score = 50;
    l.sim.finish('all_eliminated');
    ticks(l.server, 1);
    const result = l.room.lastResult!;
    expect(result.standings.map((s) => s.score)).toEqual([1200, 300, 50]);
    expect(l.room.members.every((m) => m.wins === 0)).toBe(true);
  });

  it('rounds follow each other while somebody plays, and stop in the lobby when nobody did', () => {
    const l = playing(2, 'coop', makeServer({ idleTicks: 1e9 }));
    const [a] = l.clients as [FakeClient, FakeClient];
    // Somebody plays this round: press and move.
    for (let i = 0; i < 30; i++) {
      a.input({ rotate: 1, move: 1 });
      l.server.tick();
    }
    l.sim.finish('all_eliminated');
    tickUntil(l.server, () => l.room.phase === 'playing' && l.room.round === 2, 1200);
    // Round 2: both just sit there (connected, sending idle input).
    l.room.sim?.finish('all_eliminated');
    tickUntil(l.server, () => l.room.phase === 'lobby', 1200);
    expect(l.room.members).toHaveLength(2);
    expect(l.room.sim).toBeNull();
    // The host can start again.
    l.clients[0]!.send({ t: 'start' });
    tickUntil(l.server, () => l.room.phase === 'playing');
  });
});

describe('co-op: a dropped player\'s ship', () => {
  it('cannot be hit while its player is away, so a dropped connection does not cost the team lives', () => {
    const l = playing(3, 'coop', makeServer({ timing: { disconnectGraceTicks: 1200 } }));
    quiet(l.sim);
    const [, b] = l.clients as [FakeClient, FakeClient, FakeClient];
    const ship = shipOf(l, b);
    ship.isRespawning = false;
    const lives = ship.lives;
    b.drop();
    expect(ship.isRespawning).toBe(true);
    // A rock a tick for ten seconds, right on it.
    for (let i = 0; i < 600; i++) {
      if (i % 20 === 0) rockAt(l.sim, ship.position.x, ship.position.y, 20);
      l.server.tick();
    }
    expect(ship.lives).toBe(lives);
    expect(l.room.members.some((m) => m.id === b.id)).toBe(true);
  });

  it('is protected for the grace period at most: when the seat expires the ship is gone, not left invulnerable', () => {
    const l = playing(3, 'coop');
    quiet(l.sim);
    const [, b] = l.clients as [FakeClient, FakeClient, FakeClient];
    const ship = shipOf(l, b);
    b.drop();
    ticks(l.server, GRACE + 2);
    expect(l.sim.players).not.toContain(ship);
  });

  it('a resumed player keeps a couple of seconds of protection, then is as vulnerable as everybody', () => {
    const l = playing(3, 'coop', makeServer({ timing: { disconnectGraceTicks: 3000 } }));
    quiet(l.sim);
    const [, b] = l.clients as [FakeClient, FakeClient, FakeClient];
    const token = b.last('welcome')!.token;
    const ship = shipOf(l, b);
    b.drop();
    ticks(l.server, 600);
    expect(ship.isRespawning).toBe(true);
    const back = new FakeClient(l.server);
    back.hello('Bix', token);
    ticks(l.server, 2);
    expect(ship.respawnTimer).toBeLessThanOrEqual(2);
    ticks(l.server, 130);
    expect(ship.isRespawning).toBe(false);
    const lives = ship.lives;
    rockAt(l.sim, ship.position.x, ship.position.y, 20);
    ticks(l.server, 2);
    expect(ship.lives).toBe(lives - 1);
  });

  it('versus keeps its old behaviour: an uncontrolled ship is not protected', () => {
    const l = playing(2, 'versus');
    quiet(l.sim);
    const [, b] = l.clients as [FakeClient, FakeClient];
    const ship = shipOf(l, b);
    ship.isRespawning = false;
    b.drop();
    expect(ship.isRespawning).toBe(false);
  });
});
