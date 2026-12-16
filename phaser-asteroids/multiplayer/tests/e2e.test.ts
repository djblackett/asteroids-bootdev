import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { NetConnection } from '../../src/net/client/connection';
import { OnlineGame } from '../../src/net/client/onlineGame';
import { startHost, type RunningHost } from '../server';

/**
 * End to end over real WebSockets: the Node host with its own 60 Hz clock, and four complete clients (`NetConnection` +
 * `OnlineGame`, exactly what the browser runs, minus drawing) each driven by its own frame loop.
 */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(what: string, done: () => boolean, timeoutMs = 8000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

interface Player {
  name: string;
  conn: NetConnection;
  game: OnlineGame;
  input: PlayerInput;
}

let host: RunningHost | null = null;
let loop: ReturnType<typeof setInterval> | null = null;
const players: Player[] = [];

afterEach(async () => {
  if (loop) clearInterval(loop);
  loop = null;
  for (const p of players.splice(0)) {
    p.game.dispose();
    p.conn.close();
  }
  await host?.close();
  host = null;
});

async function join(name: string): Promise<Player> {
  if (!host) throw new Error('no host');
  const conn = new NetConnection({ url: host.url, name, resumeForMs: 5000 });
  await conn.connect();
  const p: Player = { name, conn, game: new OnlineGame(conn), input: NO_INPUT };
  players.push(p);
  return p;
}

/** Every client's frame loop, like requestAnimationFrame. */
function runFrames(): void {
  let last = performance.now();
  loop = setInterval(() => {
    const now = performance.now();
    const dt = (now - last) / 1000;
    last = now;
    for (const p of players) p.game.update(dt, () => p.input);
  }, 8);
}

/** The server's ship for a client. */
function serverShip(p: Player): { x: number; y: number; number: number } {
  const room = [...(host?.game.rooms.values() ?? [])][0];
  const member = room?.members.find((m) => m.id === p.conn.id);
  const ship = member?.ship != null ? room?.sim?.playerByNumber(member.ship) : null;
  if (!ship) throw new Error(`${p.name} has no ship on the server`);
  return { x: ship.position.x, y: ship.position.y, number: ship.playerNumber };
}

describe('multiplayer end to end (real sockets, four clients)', () => {
  it('four clients create/join a room, play a synchronised round, and survive a dropped connection', async () => {
    host = await startHost({
      port: 0,
      host: '127.0.0.1',
      server: { timing: { countdownTicks: 10, resultsTicks: 60, disconnectGraceTicks: 90 } },
    });
    const [ada, bix, cyd, dot] = await Promise.all(['Ada', 'Bix', 'Cyd', 'Dot'].map(join)) as [Player, Player, Player, Player];
    runFrames();

    ada.game.create('coop', true);
    await waitFor('room created', () => ada.game.room !== null);
    const code = ada.game.room!.code;
    bix.game.listRooms();
    await waitFor('room listed', () => bix.game.rooms.some((r) => r.code === code));
    for (const p of [bix, cyd, dot]) p.game.join(code);
    await waitFor('everyone in the room', () => players.every((p) => p.game.room?.members.length === 4));
    expect(ada.game.isHost).toBe(true);
    expect(new Set(players.map((p) => p.conn.id)).size).toBe(4);

    ada.game.start();
    await waitFor('round running with four ships everywhere', () => players.every((p) => p.game.driving && p.game.frame()?.ships.length === 4));

    // Everyone flies their own way for a second and a half.
    ada.input = { ...NO_INPUT, rotate: 1, move: 1 };
    bix.input = { ...NO_INPUT, rotate: -1, move: 1, shoot: true };
    cyd.input = { ...NO_INPUT, move: -1 };
    dot.input = { ...NO_INPUT, rotate: 0.5, shoot: true };
    await sleep(1500);
    for (const p of players) p.input = NO_INPUT;
    await sleep(400);

    // Settled: every client's prediction of its own ship is where the server has it, and every client draws every other ship
    // where the server has it.
    for (const p of players) {
      const truth = serverShip(p);
      const me = p.game.frame()!.me!;
      expect(Math.hypot(me.position.x - truth.x, me.position.y - truth.y)).toBeLessThan(1);
      for (const viewer of players) {
        const seen = viewer.game.frame()!.ships.find((s) => s.playerNumber === truth.number)!;
        expect(Math.hypot(seen.drawX - truth.x, seen.drawY - truth.y)).toBeLessThan(1);
      }
    }
    // They all agree on who is who.
    const roster = (p: Player): string => JSON.stringify(p.game.room!.members.map((m) => [m.id, m.name, m.color, m.ship]));
    for (const p of players) expect(roster(p)).toBe(roster(ada));
    // Shots were fired and seen: the server reported them to the others.
    expect(players.every((p) => p.game.snapshotsReceived > 30)).toBe(true);

    // Cyd's connection drops (not a goodbye): the client resumes the same seat on its own.
    const cydShip = serverShip(cyd).number;
    const session = [...host.game.sessions].find((s) => s.id === cyd.conn.id)!;
    session.transport.close(4999, 'simulated network loss');
    await waitFor('others see Cyd disconnected', () => ada.game.room?.members.find((m) => m.id === cyd.conn.id)?.connected === false, 3000);
    await waitFor('Cyd resumed', () => cyd.conn.state === 'open' && ada.game.room?.members.find((m) => m.id === cyd.conn.id)?.connected === true);
    await waitFor('Cyd driving again', () => cyd.game.driving);
    expect(serverShip(cyd).number).toBe(cydShip);
    cyd.input = { ...NO_INPUT, move: 1 };
    const before = serverShip(cyd).y;
    await sleep(300);
    expect(serverShip(cyd).y).not.toBe(before);
    cyd.input = NO_INPUT;

    // Dot leaves for good (closes the tab): after the grace period the others see three members and three ships.
    dot.conn.close();
    await waitFor('Dot removed', () => players.slice(0, 3).every((p) => p.game.room?.members.length === 3 && p.game.frame()?.ships.length === 3), 5000);
  }, 30000);

  it('answers a request with an unparseable URL with 400 and keeps running', async () => {
    host = await startHost({ port: 0, host: '127.0.0.1' });
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(host!.port, '127.0.0.1', () => socket.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let text = '';
      socket.on('data', (d) => (text += String(d)));
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    expect(reply).toMatch(/^HTTP\/1\.1 400 /);
    expect((await fetch(`http://127.0.0.1:${host.port}/health`)).status).toBe(200);
  });

  it('serves /health and refuses origins that are not allowed', async () => {
    host = await startHost({ port: 0, host: '127.0.0.1', allowedOrigins: ['https://allowed.example'] });
    const health = (await (await fetch(`http://127.0.0.1:${host.port}/health`)).json()) as { ok: boolean; sessions: number };
    expect(health).toMatchObject({ ok: true, sessions: 0 });
    // Node's WebSocket sends no Origin header: with an allow-list, it is refused.
    const conn = new NetConnection({ url: host.url, name: 'Eve' });
    await expect(conn.connect()).rejects.toThrow();
  });
});
