import { afterEach, describe, expect, it } from 'vitest';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { createPowerUp } from '../../src/core/powerup';
import { NetConnection } from '../../src/net/client/connection';
import { OnlineGame } from '../../src/net/client/onlineGame';
import { startHost, type RunningHost } from '../server';

/**
 * AI teammates end to end (docs/multiplayer-bots.md), over real sockets: real clients (`NetConnection` + `OnlineGame`, what the
 * browser runs) in a private co-op room with bots the host asked for, against the Node host with its own clock. One person with
 * three bots, two with two, and four people with the bots feature on but unused.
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

async function start(bots = true): Promise<void> {
  host = await startHost({
    port: 0,
    host: '127.0.0.1',
    server: { maxPlayers: 4, timing: { countdownTicks: 10, resultsTicks: 60, disconnectGraceTicks: 90 }, bots: { enabled: bots } },
  });
}

async function join(name: string): Promise<Player> {
  if (!host) throw new Error('no host');
  const conn = new NetConnection({ url: host.url, name, resumeForMs: 5000 });
  await conn.connect();
  const p: Player = { name, conn, game: new OnlineGame(conn), input: NO_INPUT };
  players.push(p);
  return p;
}

function runFrames(): void {
  let last = performance.now();
  loop = setInterval(() => {
    const now = performance.now();
    const dt = (now - last) / 1000;
    last = now;
    for (const p of players) p.game.update(dt, () => p.input);
  }, 8);
}

/** The host asks for bots until the room holds `seats`, one request at a time as a person would click. */
async function fillWithBots(hostPlayer: Player, seats: number): Promise<void> {
  while ((hostPlayer.game.room?.members.length ?? 0) < seats) {
    const before = hostPlayer.game.room?.members.length ?? 0;
    hostPlayer.game.addBot();
    await waitFor('a bot seated', () => (hostPlayer.game.room?.members.length ?? 0) > before);
    await sleep(350);
  }
}

const serverRoom = () => [...(host?.game.rooms.values() ?? [])][0]!;

/** What a session on the server looks like to somebody counting resources. */
const counts = () => ({ ...host!.game.stats(), botsActive: host!.game.bots.count });

async function playRound(humans: Player[], seats: number): Promise<void> {
  const [first] = humans as [Player];
  first.game.create('coop', false);
  await waitFor('room created', () => first.game.room !== null);
  const code = first.game.room!.code;
  for (const p of humans.slice(1)) p.game.join(code);
  await waitFor('people in', () => humans.every((p) => (p.game.room?.members.length ?? 0) >= humans.length));
  await fillWithBots(first, seats);
  first.game.start();
  await waitFor('everyone has a ship and sees them all', () => humans.every((p) => p.game.driving && p.game.frame()?.ships.length === seats));
}

function expectBotsMarkedEverywhere(humans: Player[], bots: number): void {
  for (const p of humans) {
    const members = p.game.room!.members;
    expect(members.filter((m) => m.bot)).toHaveLength(bots);
    expect(members.filter((m) => !m.bot)).toHaveLength(humans.length);
    for (const m of members.filter((x) => x.bot)) expect(m).toMatchObject({ connected: true, host: false });
  }
}

describe('AI teammates over real sockets', () => {
  it('one person and three bots: the bots fly, score, and revive their teammate, all under the ordinary rules', async () => {
    await start();
    const ada = await join('Ada');
    runFrames();
    await playRound([ada], 4);
    expectBotsMarkedEverywhere([ada], 3);
    expect(counts()).toMatchObject({ players: 1, bots: 3, botsActive: 3, sessions: 4 });

    // Ada flies a little; the bots do their own thing for a few seconds.
    ada.input = { ...NO_INPUT, rotate: 1, move: 1, shoot: true };
    await sleep(4000);
    ada.input = NO_INPUT;
    const room = serverRoom();
    const botMembers = room.members.filter((m) => m.bot);
    expect(botMembers).toHaveLength(3);
    const sim = room.sim!;
    for (const m of botMembers) {
      const ship = sim.playerByNumber(m.ship!)!;
      // Their commands arrived through the real input path: numbered, validated, applied.
      expect(m.lastSeq).toBeGreaterThan(200);
      expect(m.ack).toBeGreaterThan(200);
      // And they are in the world the person sees: where the server has them.
      const seen = ada.game.frame()!.ships.find((s) => s.playerNumber === ship.playerNumber)!;
      // (Drawn a little behind the server, by design: interpolation delay, longer when the machine is busy.)
      expect(Math.hypot(seen.drawX - ship.position.x, seen.drawY - ship.position.y)).toBeLessThan(240);
    }
    // They shoot things down, which pays them as it pays anyone.
    const botScore = (): number => botMembers.reduce((n, m) => n + sim.playerByNumber(m.ship!)!.score, 0);
    await waitFor('the bots to score', () => botScore() > 0, 30000);
    expect(host!.game.roomFaults).toBe(0);

    // Take Ada out of the round and put a Revive in the field: a bot flies to it and collects it, by the rules, and Ada is back.
    const ship = sim.playerByNumber(room.members.find((m) => !m.bot)!.ship!)!;
    ship.lives = 0;
    sim.powerups.push(createPowerUp(640, 360, 'revive', () => 0.5));
    await waitFor('Ada revived by a bot', () => ship.lives > 0, 20000);
    expect(ship.lives).toBeGreaterThan(0);

    // The person leaves: the bots go with the room, nothing is left running.
    ada.conn.close();
    await waitFor('room and bots gone', () => host!.game.rooms.size === 0 && host!.game.bots.count === 0, 5000);
    expect(host!.game.sessions.size).toBe(0);
  }, 60000);

  it('two people and two bots share one round, and agree on who is who', async () => {
    await start();
    const [ada, bix] = (await Promise.all(['Ada', 'Bix'].map(join))) as [Player, Player];
    runFrames();
    await playRound([ada, bix], 4);
    expectBotsMarkedEverywhere([ada, bix], 2);
    bix.input = { ...NO_INPUT, move: 1, shoot: true };
    ada.input = { ...NO_INPUT, rotate: -1, move: 1 };
    await sleep(2500);
    for (const p of [ada, bix]) p.input = NO_INPUT;
    await sleep(500);
    const roster = (p: Player): string => JSON.stringify(p.game.room!.members.map((m) => [m.id, m.name, m.color, m.ship, m.bot ?? false]));
    expect(roster(bix)).toBe(roster(ada));
    // Only Ada, the earlier of the two people, is the host.
    expect(ada.game.isHost).toBe(true);
    expect(bix.game.isHost).toBe(false);
    // A person who is not the host cannot touch the bots.
    bix.game.addBot();
    bix.game.removeBot(ada.game.room!.members.find((m) => m.bot)!.id);
    await waitFor('refused', () => bix.game.lastError?.code === 'not_host');
    expect(ada.game.room!.members.filter((m) => m.bot)).toHaveLength(2);
    // The host sends one away, mid-round: its ship goes, the other stays flying, and the room goes on.
    const gone = ada.game.room!.members.find((m) => m.bot)!;
    ada.game.removeBot(gone.id);
    await waitFor('bot removed everywhere', () => [ada, bix].every((p) => p.game.room!.members.length === 3 && p.game.frame()?.ships.length === 3));
    expect(counts()).toMatchObject({ players: 2, bots: 1, botsActive: 1, sessions: 3 });
    // Bix goes, then Ada: the room, the bot and every connection go with the last of them.
    bix.conn.close();
    await sleep(100);
    ada.conn.close();
    await waitFor('everything gone', () => host!.game.rooms.size === 0 && host!.game.sessions.size === 0, 5000);
  }, 40000);

  it('four people, with the bots feature on and unused: ordinary multiplayer, no bot anywhere', async () => {
    await start();
    const four = (await Promise.all(['Ada', 'Bix', 'Cyd', 'Dot'].map(join))) as Player[];
    runFrames();
    await playRound(four, 4);
    expectBotsMarkedEverywhere(four, 0);
    four[0]!.input = { ...NO_INPUT, move: 1, shoot: true };
    await sleep(1500);
    expect(counts()).toMatchObject({ players: 4, bots: 0, botsActive: 0, sessions: 4 });
    // Nobody is offered a fifth: a bot added to a full room is refused.
    four[0]!.game.addBot();
    await waitFor('refused', () => four[0]!.game.lastError?.code === 'room_full');
    expect(serverRoom().members).toHaveLength(4);
  }, 30000);

  it('a server without the feature never offers it, and a public room never gets a bot', async () => {
    await start(false);
    const ada = await join('Ada');
    expect(ada.conn.bots).toBeNull();
    ada.game.create('coop', false);
    await waitFor('room', () => ada.game.room !== null);
    ada.game.addBot();
    await waitFor('refused', () => ada.game.lastError?.code === 'bots_disabled');
    await host!.close();

    await start(true);
    const bix = await join('Bix');
    expect(bix.conn.bots).toEqual({ max: 3, profiles: [] });
    bix.game.create('coop', true);
    await waitFor('room', () => bix.game.room !== null);
    bix.game.addBot();
    await waitFor('refused', () => bix.game.lastError?.code === 'bots_refused');
    expect(host!.game.bots.count).toBe(0);
    // Not in the public list either way.
    const cyd = await join('Cyd');
    cyd.game.listRooms();
    await waitFor('listed', () => cyd.game.rooms.length === 1);
    expect(cyd.game.rooms[0]).toMatchObject({ players: 1 });
  }, 20000);
});
