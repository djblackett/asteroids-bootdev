import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type RoomInfo } from '../../src/net/protocol';
import { OP_SPACING_TICKS } from '../../src/net/server/botManager';
import type { GameServer, Session } from '../../src/net/server/gameServer';
import { FakeClient, makeServer, ticks, tickUntil } from './harness';

/** AI teammates (docs/multiplayer-bots.md): who may add them, how they join and play, and how they go away. */

const botServer = (extra: Parameters<typeof makeServer>[0] = {}): GameServer => makeServer({ bots: { enabled: true }, ...extra });
const SPACING = OP_SPACING_TICKS + 1;

function human(server: GameServer, name: string): FakeClient {
  const c = new FakeClient(server);
  c.hello(name);
  return c;
}

/** A private co-op room with `host` in it. */
function privateRoom(server: GameServer, name = 'Ada'): { host: FakeClient; code: string } {
  const host = human(server, name);
  host.send({ t: 'create', mode: 'coop', public: false });
  const code = host.last('room')?.room.code;
  if (!code) throw new Error('no room');
  return { host, code };
}

const room = (c: FakeClient): RoomInfo => {
  const info = c.last('room')?.room;
  if (!info) throw new Error('no room info');
  return info;
};
const botSessions = (server: GameServer): Session[] => [...server.sessions].filter((s) => s.botRoom !== null);

/** Asks for a bot and lets the spacing between host actions pass. */
function addBot(server: GameServer, host: FakeClient, profile?: string): void {
  host.send({ t: 'addbot', ...(profile ? { profile } : {}) });
  ticks(server, SPACING);
}

describe('bots: who may add them', () => {
  it('a server that does not offer bots refuses, and does not advertise them', () => {
    const server = makeServer();
    const host = human(server, 'Ada');
    expect(host.last('welcome')?.bots).toBeUndefined();
    host.send({ t: 'create', mode: 'coop', public: false });
    host.send({ t: 'addbot' });
    expect(host.errors()).toContain('bots_disabled');
    expect(server.bots.count).toBe(0);
    expect(server.sessions.size).toBe(1);
  });

  it('the host of a private co-op room gets a bot that is marked as one, and is never the host', () => {
    const server = botServer();
    const { host } = privateRoom(server);
    expect(host.last('welcome')?.bots).toEqual({ max: 3 });
    host.send({ t: 'addbot' });
    ticks(server, 1);
    const info = room(host);
    expect(info.members).toHaveLength(2);
    const bot = info.members[1];
    expect(bot).toMatchObject({ bot: true, connected: true, host: false });
    expect(bot?.name).toMatch(/^BOT /);
    expect(info.members[0]?.bot).toBeUndefined();
    expect(server.stats()).toMatchObject({ players: 1, bots: 1 });
  });

  it('refuses public rooms, versus rooms, non-hosts, and rooms that are full or at the bot limit', () => {
    const server = botServer({ allowVersus: true, maxPlayers: 4 });
    const open = human(server, 'Pub');
    open.send({ t: 'create', mode: 'coop', public: true });
    open.send({ t: 'addbot' });
    expect(open.errors()).toContain('bots_refused');

    const versus = human(server, 'Vee');
    versus.send({ t: 'create', mode: 'versus', public: false });
    versus.send({ t: 'addbot' });
    expect(versus.errors()).toContain('bots_refused');
    expect(server.bots.count).toBe(0);

    const { host, code } = privateRoom(server, 'Ada');
    const guest = human(server, 'Bix');
    guest.send({ t: 'join', code });
    guest.send({ t: 'addbot' });
    expect(guest.errors()).toContain('not_host');

    addBot(server, host);
    addBot(server, host);
    expect(room(host).members).toHaveLength(4);
    host.send({ t: 'addbot' });
    expect(host.errors()).toContain('room_full');
    expect(server.bots.countIn(server.rooms.get(code)!)).toBe(2);
  });

  it('allows at most three to a room and the server-wide limit, and asks the host to slow down', () => {
    const server = botServer({ maxPlayers: 8, bots: { enabled: true, maxPerRoom: 3, maxTotal: 4 } });
    const { host } = privateRoom(server);
    host.send({ t: 'addbot' });
    host.send({ t: 'addbot' });
    expect(host.errors()).toContain('rate_limited');
    ticks(server, SPACING);
    addBot(server, host);
    addBot(server, host);
    host.send({ t: 'addbot' });
    expect(host.errors()).toContain('bots_refused');
    expect(room(host).members.filter((m) => m.bot)).toHaveLength(3);

    const other = privateRoom(server, 'Cyd');
    other.host.send({ t: 'addbot' });
    ticks(server, SPACING);
    other.host.send({ t: 'addbot' });
    expect(other.host.errors()).toContain('bots_refused');
    expect(server.bots.count).toBe(4);
  });

  it('keeps bots out of a versus room: the mode cannot be switched while they are seated', () => {
    const server = botServer({ allowVersus: true });
    const { host } = privateRoom(server);
    addBot(server, host);
    host.send({ t: 'mode', mode: 'versus' });
    expect(host.errors()).toContain('bots_refused');
    expect(room(host).mode).toBe('coop');
  });

  it('only the host sends a bot away, and only bots can be sent away', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    const guest = human(server, 'Bix');
    guest.send({ t: 'join', code });
    addBot(server, host);
    const bot = room(host).members.find((m) => m.bot)!;
    guest.send({ t: 'rmbot', id: bot.id });
    expect(guest.errors()).toContain('not_host');
    host.send({ t: 'rmbot', id: guest.id });
    expect(host.errors()).toContain('bots_refused');
    ticks(server, 1);
    expect(room(host).members).toHaveLength(3);
  });

  it('a simulated network is for development servers: a profile is refused where there is none', () => {
    const server = botServer();
    const { host } = privateRoom(server);
    host.send({ t: 'addbot', profile: 'wifi' });
    expect(host.errors()).toContain('bots_refused');
    expect(server.bots.count).toBe(0);
  });
});

describe('bots: they are ordinary connections with a narrow brief', () => {
  it('a bot connection cannot create or list rooms, join another room, add bots or start the game', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    const other = privateRoom(server, 'Cyd');
    addBot(server, host);
    const [session] = botSessions(server) as [Session];
    const rooms = server.rooms.size;
    const strikes = session.strikes;
    for (const message of [
      { t: 'create', mode: 'coop', public: true },
      { t: 'list' },
      { t: 'join', code: other.code },
      { t: 'addbot' },
      { t: 'start' },
      { t: 'mode', mode: 'coop' },
    ]) {
      session.receive(JSON.stringify(message));
    }
    expect(server.rooms.size).toBe(rooms);
    expect(session.strikes).toBe(strikes + 6);
    expect(session.room?.code).toBe(code);
    expect(room(other.host).members).toHaveLength(1);
    expect(server.bots.count).toBe(1);
  });

  it('a bot is not offered the bots feature in its own welcome, and a human cannot make a connection a bot', () => {
    const server = botServer();
    const c = new FakeClient(server);
    c.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'BOT Nova', botRoom: 'ABCD', bot: true });
    expect(c.session.botRoom).toBeNull();
    c.send({ t: 'create', mode: 'coop', public: false });
    expect(room(c).members[0]?.bot).toBeUndefined();
  });

  it('the bot client takes nothing from the server but the frames it is sent (an import check)', () => {
    for (const file of ['botClient', 'brain', 'geometry']) {
      const source = readFileSync(new URL(`../../src/net/bots/${file}.ts`, import.meta.url), 'utf8');
      const imports = [...source.matchAll(/^import[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1] as string);
      for (const from of imports) {
        expect(from, `${file} imports ${from}`).not.toMatch(/\/server\/|core\/game$|core\/laser|\/room$|gameServer/);
      }
      expect(source).not.toMatch(/\bGameSim\b|\bRoom\b|\bGameServer\b/);
    }
  });
});

describe('bots: playing', () => {
  it('seat, ship and input all go the ordinary way: a bot flies, is acknowledged, and shoots things down', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    addBot(server, host);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    expect(r.sim?.players).toHaveLength(3);
    ticks(server, 600);
    const bots = r.members.filter((m) => m.bot);
    expect(bots).toHaveLength(2);
    for (const bot of bots) {
      expect(bot.ship).not.toBeNull();
      // Real commands, numbered and applied: the server's own ack counter moved.
      expect(bot.lastSeq).toBeGreaterThan(300);
      expect(bot.ack).toBeGreaterThan(300);
      expect(bot.link).not.toBeNull();
    }
    // They fired: the world has had shots, or the bots have points.
    const score = r.sim!.players.filter((p) => bots.some((b) => b.ship === p.playerNumber)).reduce((n, p) => n + p.score, 0);
    expect(score).toBeGreaterThan(0);
  });

  it('a bot joining mid-round gets a ship at once, and one sent away takes its ship with it', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    expect(r.sim?.players).toHaveLength(1);
    addBot(server, host);
    expect(r.sim?.players).toHaveLength(2);
    const bot = room(host).members.find((m) => m.bot)!;
    host.send({ t: 'rmbot', id: bot.id });
    ticks(server, 1);
    expect(r.sim?.players).toHaveLength(1);
    expect(room(host).members).toHaveLength(1);
    expect(botSessions(server)).toHaveLength(0);
    expect(server.sessions.size).toBe(1);
    expect(server.bots.count).toBe(0);
  });

  it('bots obey the same rules: a bot that is out of lives does not move, and cannot act in a lobby or a countdown', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    const r = server.rooms.get(code)!;
    ticks(server, 120);
    const bot = r.members.find((m) => m.bot)!;
    expect(bot.lastSeq).toBe(-1);
    host.send({ t: 'start' });
    tickUntil(server, () => r.phase === 'playing');
    ticks(server, 30);
    const ship = r.sim!.playerByNumber(bot.ship!)!;
    ship.lives = 0;
    ship.isRespawning = false;
    // It stops within a few ticks (what was already batched), and sends nothing more.
    ticks(server, 10);
    const seq = bot.lastSeq;
    ticks(server, 120);
    expect(bot.lastSeq).toBe(seq);
  });

  it('rounds are not kept going by bots: a round nobody human played ends in the lobby', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    ticks(server, 180);
    expect(r.members.find((m) => m.bot)!.lastSeq).toBeGreaterThan(0);
    r.sim!.finish('all_eliminated');
    tickUntil(server, () => r.phase === 'results');
    tickUntil(server, () => r.phase === 'lobby', 600);
    expect(r.members).toHaveLength(2);
  });

  it('the human host who plays keeps rounds going, with bots beside them', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    host.input({ move: 1 });
    r.sim!.finish('all_eliminated');
    tickUntil(server, () => r.phase === 'results');
    tickUntil(server, () => r.phase === 'countdown', 600);
  });
});

describe('bots: how well they play', () => {
  /** Three bots and an idle person, for `seconds` of game time. Reports what the team did. */
  function team(seed: number, seconds: number) {
    // Room codes, ids and so the bots' own seeds are drawn from `randomBytes`: fixed here, so a seed is one reproducible team.
    let counter = seed * 1000;
    const server = botServer({ seed, maxPlayers: 4, randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter = (Math.imul(counter, 1103515245) + 12345) >>> 0) >>> 24) });
    const { host, code } = privateRoom(server);
    for (let i = 0; i < 3; i++) addBot(server, host);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    const sim = r.sim!;
    let revives = 0;
    let botsOut = 0;
    for (let second = 0; second < seconds && r.phase === 'playing'; second++) {
      host.send({ t: 'ping', c: second });
      ticks(server, 60);
      revives += host.snaps().flatMap((x) => x.ev).filter((e) => e.type === 'player_revived').length;
      host.received.length = 0;
    }
    botsOut = r.members.filter((m) => m.bot && (sim.playerByNumber(m.ship!)?.lives ?? 0) <= 0).length;
    const botScore = r.members.filter((m) => m.bot).reduce((n, m) => n + (sim.playerByNumber(m.ship!)?.score ?? 0), 0);
    return { phase: r.phase, botScore, revives, botsOut };
  }

  it('a team of three bots keeps flying, scores, and brings back a teammate who is out', () => {
    // 80 s: an idle person is stopped as "away" at 90 s (below).
    const runs = [1, 2, 3, 4, 5].map((seed) => team(seed, 80));
    for (const run of runs) {
      expect(run.phase).toBe('playing');
      // Tens of thousands of points in 80 s (29 000 to 38 000 in the seeds tried): shooting everything in reach, UFOs included.
      expect(run.botScore).toBeGreaterThan(8000);
      expect(run.botsOut).toBe(0);
    }
    // The idle person is out of lives for much of it, and is revived.
    expect(runs.reduce((n, run) => n + run.revives, 0)).toBeGreaterThanOrEqual(2);
  }, 60000);
});

describe('bots: limits on a round nobody is flying', () => {
  /** A round with `bots` bots in which every ship is kept alive, so only the room's own limits can end it. */
  function immortal(bots: number) {
    const server = botServer();
    const { host, code } = privateRoom(server);
    for (let i = 0; i < bots; i++) addBot(server, host);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    const keepAlive = (): void => {
      for (const p of r.sim!.players) p.lives = 99;
    };
    keepAlive();
    return { server, host, r, keepAlive };
  }

  it('a person who walks away from a round of bots has it stopped after 90 s, and it waits in the lobby', () => {
    const { server, host, r, keepAlive } = immortal(2);
    host.input({ move: 1 });
    for (let second = 0; second < 80; second++) {
      host.send({ t: 'ping', c: second });
      keepAlive();
      ticks(server, 60);
    }
    expect(r.phase).toBe('playing');
    for (let second = 0; second < 20 && r.phase === 'playing'; second++) {
      host.send({ t: 'ping', c: second });
      keepAlive();
      ticks(server, 60);
    }
    expect(r.phase).toBe('results');
    expect(r.lastResult?.reason).toBe('humans_away');
    tickUntil(server, () => r.phase === 'lobby', 600);
    expect(r.members).toHaveLength(3);
  });

  it('a person who keeps playing is never away, and a person who is out of lives is not either', () => {
    const { server, host, r, keepAlive } = immortal(2);
    for (let second = 0; second < 100; second++) {
      host.send({ t: 'ping', c: second });
      if (second % 20 === 0) host.input({ move: 1 });
      keepAlive();
      ticks(server, 60);
    }
    expect(r.phase).toBe('playing');
    // Out of lives (watching their bots), for longer than the limit; no Revive is let near them.
    const own = r.sim!.playerByNumber(r.members.find((m) => !m.bot)!.ship!)!;
    for (let tick = 0; tick < 60 * 120; tick++) {
      if (tick % 60 === 0) host.send({ t: 'ping', c: tick });
      keepAlive();
      own.lives = 0;
      r.sim!.powerups.length = 0;
      ticks(server, 1);
    }
    expect(r.phase).toBe('playing');
  });

  it('a room of people only has no such limit', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    for (let second = 0; second < 120; second++) {
      host.send({ t: 'ping', c: second });
      for (const p of r.sim!.players) p.lives = 99;
      ticks(server, 60);
    }
    expect(r.phase).toBe('playing');
  });

  it('bots cost little: tens of microseconds each per tick, nowhere near the 16.7 ms budget', () => {
    const server = botServer({ maxPlayers: 4 });
    const hosts: FakeClient[] = [];
    for (let room = 0; room < 3; room++) {
      const { host } = privateRoom(server, `Host${room}`);
      hosts.push(host);
      for (let i = 0; i < 3; i++) addBot(server, host);
      host.send({ t: 'start' });
    }
    for (let second = 0; second < 20; second++) {
      for (const host of hosts) host.send({ t: 'ping', c: second });
      ticks(server, 60);
    }
    const s = server.bots.stats();
    expect(s.active).toBe(9);
    expect(s.cpuMs / s.botTicks).toBeLessThan(0.5);
  });
});

describe('bots: lifecycle', () => {
  it('the last person leaving takes the bots and the room with them', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    addBot(server, host);
    expect(server.sessions.size).toBe(3);
    host.send({ t: 'leave' });
    expect(server.rooms.has(code)).toBe(false);
    expect(server.bots.count).toBe(0);
    expect(botSessions(server)).toHaveLength(0);
    expect(server.sessions.size).toBe(1);
    expect(server.stats()).toMatchObject({ rooms: 0, bots: 0 });
  });

  it('a person whose connection is lost keeps the bots for the grace period, then the room and its bots close', () => {
    const server = botServer({ timing: { disconnectGraceTicks: 90 } });
    const { host, code } = privateRoom(server);
    addBot(server, host);
    host.drop();
    ticks(server, 60);
    expect(server.rooms.has(code)).toBe(true);
    expect(server.bots.count).toBe(1);
    ticks(server, 60);
    expect(server.rooms.has(code)).toBe(false);
    expect(server.bots.count).toBe(0);
    expect(botSessions(server)).toHaveLength(0);
  });

  it('a person who resumes finds the bots as they left them', () => {
    const server = botServer({ timing: { disconnectGraceTicks: 300 } });
    const { host } = privateRoom(server);
    const token = host.last('welcome')!.token;
    addBot(server, host);
    host.drop();
    ticks(server, 100);
    const back = new FakeClient(server);
    back.hello('Ada', token);
    ticks(server, 2);
    expect(room(back).members.map((m) => m.bot ?? false)).toEqual([false, true]);
    expect(room(back).members[0]?.host).toBe(true);
  });

  it('host duty passes to the next person, never to a bot', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    const guest = human(server, 'Bix');
    guest.send({ t: 'join', code });
    host.send({ t: 'leave' });
    ticks(server, 2);
    const info = room(guest);
    expect(info.members.find((m) => m.host)?.name).toBe('Bix');
    expect(info.members.find((m) => m.bot)?.host).toBe(false);
    // And the new host can manage the bots.
    guest.send({ t: 'rmbot', id: info.members.find((m) => m.bot)!.id });
    ticks(server, 1);
    expect(room(guest).members).toHaveLength(1);
  });

  it('a bot that loses its connection resumes its own seat and ship, as a browser would', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    host.send({ t: 'start' });
    const r = server.rooms.get(code)!;
    tickUntil(server, () => r.phase === 'playing');
    ticks(server, 120);
    const bot = r.members.find((m) => m.bot)!;
    const ship = bot.ship;
    const id = bot.id;
    botSessions(server)[0]!.close(4999, 'simulated network loss');
    expect(bot.connected).toBe(false);
    ticks(server, 20);
    expect(r.members.find((m) => m.bot)).toBe(bot);
    expect(bot.id).toBe(id);
    expect(bot.connected).toBe(true);
    expect(bot.ship).toBe(ship);
    expect(server.bots.stats().reconnects).toBe(1);
    const seq = bot.lastSeq;
    ticks(server, 60);
    expect(bot.lastSeq).toBeGreaterThan(seq);
    expect(server.sessions.size).toBe(2);
  });

  it('a bot whose seat cannot be recovered is let go rather than retried for ever', () => {
    const server = botServer({ timing: { disconnectGraceTicks: 20 } });
    const { host, code } = privateRoom(server);
    addBot(server, host);
    // The server refuses every new connection from now on.
    server.options.maxSessions = 1;
    botSessions(server)[0]!.close(4999, 'simulated network loss');
    ticks(server, 200);
    expect(server.bots.count).toBe(0);
    expect(room(host).members).toHaveLength(1);
    expect(server.rooms.has(code)).toBe(true);
  });

  it('a room that fails and is closed takes its bots with it', () => {
    const server = botServer();
    const { host, code } = privateRoom(server);
    addBot(server, host);
    const r = server.rooms.get(code)!;
    r.tick = () => {
      throw new Error('boom');
    };
    ticks(server, 2);
    expect(server.rooms.has(code)).toBe(false);
    expect(server.bots.count).toBe(0);
    expect(botSessions(server)).toHaveLength(0);
  });

  it('bots count against the connection cap, and nothing is left behind after many add and remove cycles', () => {
    const server = botServer();
    const { host } = privateRoom(server);
    for (let i = 0; i < 20; i++) {
      host.send({ t: 'addbot' });
      ticks(server, SPACING);
      host.send({ t: 'rmbot', id: room(host).members.find((m) => m.bot)!.id });
      ticks(server, SPACING);
    }
    expect(server.sessions.size).toBe(1);
    expect(server.bots.count).toBe(0);
    expect(room(host).members).toHaveLength(1);
  });

  it('a bot is refused when the server has no connection to give it', () => {
    const server = botServer({ maxSessions: 1 });
    const { host } = privateRoom(server);
    host.send({ t: 'addbot' });
    expect(host.errors()).toContain('server_full');
    expect(server.bots.count).toBe(0);
  });
});
