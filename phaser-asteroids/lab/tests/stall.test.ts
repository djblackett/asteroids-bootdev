/** Real clients, the real server and both proxies: a link that falls silent and comes back. */
import { afterEach, describe, expect, it } from 'vitest';
import { startHost, type RunningHost } from '../../multiplayer/server';
import { LASER_BEAM_MAX_SHOTS } from '../../src/core/constants';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { NetConnection, type ConnectionOptions } from '../../src/net/client/connection';
import { OnlineGame } from '../../src/net/client/onlineGame';
import { parseCommand } from '../shared/commands';
import { Network, type NetCommand } from '../server/network';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, done: () => boolean, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

interface Player {
  conn: NetConnection;
  game: OnlineGame;
  states: string[];
  errors: string[];
  input: PlayerInput;
}

let host: RunningHost | null = null;
let network: Network | null = null;
let loop: ReturnType<typeof setInterval> | null = null;
const players: Player[] = [];
/** The most members the room ever had, and every name it held twice. */
let mostMembers = 0;

afterEach(async () => {
  if (loop) clearInterval(loop);
  for (const p of players.splice(0)) {
    p.game.dispose();
    p.conn.close();
  }
  await network?.close();
  await host?.close();
  mostMembers = 0;
});

const run = (line: string): void => {
  const parsed = parseCommand(line);
  if (!parsed.ok) throw new Error(parsed.error);
  network!.apply(parsed.command as NetCommand);
};

const room = () => [...host!.game.rooms.values()][0]!;

function shipOf(p: Player) {
  const member = room().members.find((m) => m.id === p.conn.id)!;
  return room().sim!.playerByNumber(member.ship!)!;
}

/** Two clients flying. The server's burst allowance is small, so a 2.5 s backlog is already more than it. */
async function flying(options: Partial<ConnectionOptions> = {}) {
  host = await startHost({ port: 0, host: '127.0.0.1', server: { seed: 3, rateBurst: 20, timing: { countdownTicks: 3 } } });
  network = await Network.start({ upstream: host.url, seed: 3 });
  for (const [i, name] of ['Alpha', 'Bravo'].entries()) {
    const conn = new NetConnection({ url: network.url(i === 0 ? 'p1' : 'p2'), name, ...options });
    const states: string[] = [];
    const errors: string[] = [];
    conn.onState((s) => states.push(s));
    conn.on((m) => {
      if (m.t === 'error') errors.push(m.code);
    });
    await conn.connect();
    players.push({ conn, game: new OnlineGame(conn), states, errors, input: NO_INPUT });
  }
  const [a, b] = players as [Player, Player];
  a.game.create('coop', true);
  await waitFor('a room', () => !!a.game.room);
  b.game.join(a.game.room!.code);
  await waitFor('two members', () => a.game.room?.members.length === 2);
  a.game.start();
  let last = performance.now();
  loop = setInterval(() => {
    const now = performance.now();
    for (const p of players) p.game.update((now - last) / 1000, () => p.input);
    last = now;
    for (const r of host!.game.rooms.values()) mostMembers = Math.max(mostMembers, r.members.length);
  }, 8);
  await waitFor('both driving', () => players.every((p) => p.game.driving));
  // Nothing to run into: whatever changes on a ship is the netcode's doing.
  const sim = room().sim!;
  sim.asteroids.length = 0;
  sim.spawner.spawnTimer = -1e9;
  sim.ufoSpawner.enabled = false;
  return { a, b };
}

describe('a stalled connection, end to end', () => {
  it('rides out repeated stalls on the same connection, and acts out nothing pressed during them', async () => {
    const { a } = await flying();
    const ship = shipOf(a);
    ship.score = 700;
    for (let i = 0; i < 2; i++) {
      run('stall p1 2.5');
      await sleep(400);
      a.input = { ...NO_INPUT, laser: true };
      await sleep(300);
      a.input = NO_INPUT;
      await sleep(2600);
    }
    expect(a.states).not.toContain('reconnecting');
    expect(a.states).not.toContain('closed');
    expect(a.errors).toEqual([]);
    expect(shipOf(a)).toBe(ship);
    expect(ship.score).toBe(700);
    expect(ship.laser.shotsRemaining).toBe(LASER_BEAM_MAX_SHOTS);
    expect(mostMembers).toBe(2);
  }, 30_000);

  it('abandons a long-silent link and resumes the same ship, with no second player', async () => {
    const { a, b } = await flying({ silenceMs: 1500, attemptTimeoutMs: 1500 });
    const id = a.conn.id;
    const ship = shipOf(a);
    ship.score = 700;
    run('stall p1 5');
    await waitFor('the client to give up on the socket', () => a.conn.state === 'reconnecting', 5000);
    await waitFor('the resume', () => a.conn.state === 'open' && b.game.room!.members.every((m) => m.connected), 12_000);
    expect(a.conn.id).toBe(id);
    expect(a.conn.resumed).toBe(true);
    await waitFor('driving again', () => a.game.driving);
    expect(shipOf(a)).toBe(ship);
    expect(ship.score).toBe(700);
    expect(mostMembers).toBe(2);
    a.input = { ...NO_INPUT, move: 1 };
    const y = ship.position.y;
    await sleep(300);
    expect(ship.position.y).not.toBe(y);
  }, 30_000);
});
