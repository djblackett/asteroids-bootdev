import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { makeServer, FakeClient, ticks, tickUntil } from '../../multiplayer/tests/harness';
import { OP_SPACING_TICKS } from '../../src/net/server/botManager';
import { linksOf, makeBotNetwork } from '../server/botNetwork';
import type { Presets } from '../server/tours';

/** Simulated network conditions for individual AI teammates (docs/multiplayer-bots.md): the lab's presets on a bot's own link. */

const presets = JSON.parse(readFileSync(new URL('../presets.json', import.meta.url), 'utf8')) as Presets;
const network = makeBotNetwork(presets);

function room(server = makeServer({ bots: { enabled: true, network }, maxPlayers: 4 })) {
  const host = new FakeClient(server);
  host.hello('Ada');
  host.send({ t: 'create', mode: 'coop', public: false });
  const code = host.last('room')!.room.code;
  return { server, host, code, room: server.rooms.get(code)! };
}

describe('bot network profiles', () => {
  it('turn the lab presets into the links they describe, per direction', () => {
    expect(linksOf('clean', presets)).toMatchObject({ up: { latencyMs: 0, lossPct: 0 }, down: { latencyMs: 0 } });
    expect(linksOf('broadband', presets)).toMatchObject({ up: { latencyMs: 20, jitterMs: 3 }, down: { latencyMs: 20, jitterMs: 3 } });
    expect(linksOf('mobile', presets)).toMatchObject({ up: { latencyMs: 60, bandwidthKbps: 2000 }, down: { latencyMs: 50, bandwidthKbps: 8000 } });
    expect(network.profiles).toContain('awful');
  });

  it('are advertised, and a host may pick one; a profile the server does not know is refused', () => {
    const { server, host } = room();
    expect(host.last('welcome')!.bots).toMatchObject({ max: 3 });
    expect(host.last('welcome')!.bots!.profiles).toContain('wifi');
    host.send({ t: 'addbot', profile: 'nonsense' });
    expect(host.errors()).toContain('bots_refused');
    ticks(server, OP_SPACING_TICKS + 1);
    host.send({ t: 'addbot', profile: 'transatlantic' });
    expect(host.errors().filter((e) => e === 'bots_refused')).toHaveLength(1);
  });

  it('delay a bot: on a long link it takes its seat later than a bot on a clean one, and the lobby says which profile it has', () => {
    const { server, host, room: r } = room();
    host.send({ t: 'addbot' });
    ticks(server, OP_SPACING_TICKS + 1);
    host.send({ t: 'addbot', profile: 'awful' });
    // The clean bot is seated straight away; the one on the awful link has said hello, and the answer is on its way.
    expect(r.members).toHaveLength(2);
    ticks(server, 3);
    expect(r.members).toHaveLength(2);
    tickUntil(server, () => r.members.length === 3, 200);
    const info = host.last('room')!.room;
    ticks(server, 2);
    const latest = host.last('room')!.room;
    expect(latest.members.find((m) => m.profile === 'awful')?.bot).toBe(true);
    expect(latest.members.filter((m) => m.bot && m.profile === undefined)).toHaveLength(1);
    expect(info.members.length).toBeGreaterThan(1);
  });

  it('a bot on a bad link plays on, falls behind the one on a clean link, and is cleaned up with the room', () => {
    const { server, host, room: r, code } = room();
    host.send({ t: 'addbot' });
    ticks(server, OP_SPACING_TICKS + 1);
    host.send({ t: 'addbot', profile: 'congested' });
    tickUntil(server, () => r.members.length === 3, 400);
    host.send({ t: 'start' });
    tickUntil(server, () => r.phase === 'playing', 400);
    for (let second = 0; second < 20; second++) {
      host.send({ t: 'ping', c: second });
      ticks(server, 60);
    }
    const [, clean, bad] = r.members as [unknown, (typeof r.members)[number], (typeof r.members)[number]];
    expect(bad.profile).toBe('congested');
    expect(bad.connected).toBe(true);
    expect(bad.ship).not.toBeNull();
    // It flies, but the server received fewer of its commands in time than the clean bot's, and had to wait on it at times.
    expect(bad.lastSeq).toBeGreaterThan(100);
    expect(bad.lastSeq).toBeLessThan(clean.lastSeq);
    // Same rules for both: the room is still one room with one world.
    expect(r.sim!.players).toHaveLength(3);
    host.send({ t: 'leave' });
    ticks(server, 2);
    expect(server.rooms.has(code)).toBe(false);
    expect(server.bots.count).toBe(0);
    expect(server.bots.clock.pending).toBe(0);
  });

  it('a bot that the link drops reconnects through the ordinary resume, and the link starts clean', () => {
    const { server, host, room: r } = room();
    host.send({ t: 'addbot', profile: 'wifi' });
    tickUntil(server, () => r.members.length === 2, 200);
    host.send({ t: 'start' });
    tickUntil(server, () => r.phase === 'playing', 400);
    ticks(server, 120);
    const bot = r.members[1]!;
    const ship = bot.ship;
    [...server.sessions].find((s) => s.botRoom !== null)!.close(4999, 'the link dropped');
    ticks(server, 120);
    expect(bot.connected).toBe(true);
    expect(bot.ship).toBe(ship);
    expect(server.bots.stats().reconnects).toBe(1);
  });
});
