import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { multiplayerUrl } from '../../src/net/client/serverUrl';
import { PROTOCOL_VERSION } from '../../src/net/protocol';
import { DEFAULT_SERVER_OPTIONS } from '../../src/net/server/gameServer';
import { clientAddress, envInt, hostOptionsFromEnv, startHost, type RunningHost } from '../server';
import { FakeClient, lobby, makeServer, playing, ticks } from './harness';

/** The beta's release settings: the versus flag, fault isolation, behind-a-proxy addresses, the environment, and /health. */

describe('versus feature flag', () => {
  it('is on for the library and the lab, and off in the production host\'s defaults', () => {
    expect(DEFAULT_SERVER_OPTIONS.allowVersus).toBe(true);
    expect(hostOptionsFromEnv({}).server?.allowVersus).toBe(false);
    expect(hostOptionsFromEnv({ MP_VERSUS: '1' }).server?.allowVersus).toBe(true);
    // Only exactly "1": a stray "0", "false" or "yes" does not enable an experimental mode.
    for (const v of ['0', 'false', 'yes', '']) expect(hostOptionsFromEnv({ MP_VERSUS: v }).server?.allowVersus).toBe(false);
  });

  it('the welcome offers the modes the server allows', () => {
    const co = new FakeClient(makeServer({ allowVersus: false }));
    expect(co.hello('Ada').modes).toEqual(['coop']);
    const both = new FakeClient(makeServer());
    expect(both.hello('Ada').modes).toEqual(['coop', 'versus']);
  });

  it('refuses to make a versus room, even for a client that was never shown the button', () => {
    const server = makeServer({ allowVersus: false });
    const c = new FakeClient(server);
    c.hello('Ada');
    c.send({ t: 'create', mode: 'versus', public: true });
    expect(c.errors()).toContain('mode_disabled');
    expect(server.rooms.size).toBe(0);
    expect(c.session.room).toBeNull();
    // Co-op is untouched.
    c.send({ t: 'create', mode: 'coop', public: true });
    expect(server.rooms.size).toBe(1);
  });

  it('refuses to switch a room to versus', () => {
    const server = makeServer({ allowVersus: false });
    const l = lobby(2, 'coop', server);
    l.clients[0]!.send({ t: 'mode', mode: 'versus' });
    expect(l.clients[0]!.errors()).toContain('mode_disabled');
    expect(l.room.mode).toBe('coop');
    // And it still starts as co-op.
    l.clients[0]!.send({ t: 'start' });
    ticks(server, 10);
    expect(l.room.mode).toBe('coop');
  });

  it('with the flag on, versus still works as it did', () => {
    const l = playing(2, 'versus', makeServer({ allowVersus: true }));
    expect(l.room.mode).toBe('versus');
    expect(l.room.phase).toBe('playing');
  });
});

describe('room capacity', () => {
  it('seats are the server\'s setting, and the room says so', () => {
    const server = makeServer({ maxPlayers: 4 });
    const l = lobby(4, 'coop', server);
    expect(l.room.full).toBe(true);
    expect(l.room.info().maxPlayers).toBe(4);
    expect(l.room.summary().maxPlayers).toBe(4);
    const extra = new FakeClient(server);
    extra.hello('Eve');
    extra.send({ t: 'join', code: l.code });
    expect(extra.errors()).toContain('room_full');
    // A full room is not offered in the list.
    extra.send({ t: 'list' });
    expect(extra.last('rooms')?.rooms).toHaveLength(0);
  });

  it('can never exceed what the protocol and the eight spawn points support', () => {
    const server = makeServer({ maxPlayers: 50 });
    const l = lobby(8, 'coop', server);
    expect(l.room.full).toBe(true);
  });
});

describe('one room failing does not take the others down', () => {
  it('a room whose tick throws is closed and its members told; other rooms play on', () => {
    const server = makeServer();
    const bad = playing(2, 'coop', server);
    const good = playing(2, 'coop', server);
    (bad.room.sim as unknown as { stepAll: () => never }).stepAll = () => {
      throw new Error('boom');
    };
    expect(() => ticks(server, 5)).not.toThrow();
    expect(server.rooms.has(bad.code)).toBe(false);
    expect(server.roomFaults).toBe(1);
    expect(bad.clients[0]!.errors()).toContain('server_error');
    expect(bad.clients[0]!.last('left')?.reason).toBe('closed');
    expect(bad.clients[0]!.session.room).toBeNull();
    // The survivors keep getting snapshots, and the failed room's players can make a new room.
    const before = good.clients[0]!.snaps().length;
    ticks(server, 10);
    expect(good.clients[0]!.snaps().length).toBeGreaterThan(before);
    expect(server.rooms.has(good.code)).toBe(true);
    bad.clients[0]!.send({ t: 'create', mode: 'coop', public: true });
    expect(bad.clients[0]!.session.room).not.toBeNull();
  });
});

describe('addresses behind a reverse proxy', () => {
  const req = (peer: string, xff?: string | string[]) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }) as never;

  it('without a trusted proxy the header is ignored: it is whatever the client says', () => {
    expect(clientAddress(req('10.0.0.1', '1.2.3.4'), 0)).toBe('10.0.0.1');
  });

  it('with one proxy, the address the proxy saw is the last entry; whatever a client put in front of it is never used', () => {
    expect(clientAddress(req('10.0.0.1', '203.0.113.9'), 1)).toBe('203.0.113.9');
    expect(clientAddress(req('10.0.0.1', '6.6.6.6, 203.0.113.9'), 1)).toBe('203.0.113.9');
    expect(clientAddress(req('10.0.0.1', ['6.6.6.6', '203.0.113.9']), 1)).toBe('203.0.113.9');
  });

  it('with two proxies it is the second from the right', () => {
    expect(clientAddress(req('10.0.0.1', '6.6.6.6, 203.0.113.9, 10.1.1.1'), 2)).toBe('203.0.113.9');
  });

  it('falls back to the socket for a missing, short or malformed header, and reads IPv6 and mapped addresses', () => {
    expect(clientAddress(req('10.0.0.1'), 1)).toBe('10.0.0.1');
    expect(clientAddress(req('10.0.0.1', ''), 1)).toBe('10.0.0.1');
    expect(clientAddress(req('10.0.0.1', '203.0.113.9'), 2)).toBe('10.0.0.1');
    expect(clientAddress(req('10.0.0.1', '<script>'), 1)).toBe('10.0.0.1');
    expect(clientAddress(req('10.0.0.1', 'x'.repeat(200)), 1)).toBe('10.0.0.1');
    expect(clientAddress(req('10.0.0.1', '2001:db8::1'), 1)).toBe('2001:db8::1');
    expect(clientAddress(req('10.0.0.1', '::ffff:203.0.113.9'), 1)).toBe('203.0.113.9');
  });
});

describe('environment', () => {
  it('has the beta\'s defaults and ignores malformed numbers', () => {
    const o = hostOptionsFromEnv({});
    expect(o).toMatchObject({ port: 8790, maxPerIp: 16, trustProxy: 0, statsSeconds: 60, deflate: true });
    expect(o.server).toMatchObject({ maxPlayers: 4, maxRooms: 200, maxSessions: 1000, allowVersus: false });
    const odd = hostOptionsFromEnv({ MP_PORT: 'eighty', MP_MAX_PLAYERS: '-3', MP_MAX_PER_IP: '0', MP_TRUST_PROXY: '1.5' });
    expect(odd).toMatchObject({ port: 8790, maxPerIp: 16, trustProxy: 0 });
    expect(odd.server?.maxPlayers).toBe(4);
    expect(envInt('12', 3)).toBe(12);
    expect(envInt(undefined, 3)).toBe(3);
  });

  it('reads the deployment settings', () => {
    const o = hostOptionsFromEnv({
      MP_PORT: '9000',
      MP_HOST: '127.0.0.1',
      MP_ALLOWED_ORIGINS: 'https://play.example.com, https://staging.example.com',
      MP_TRUST_PROXY: '1',
      MP_MAX_PLAYERS: '3',
      MP_GRACE_SECONDS: '20',
      MP_DEFLATE: '0',
    });
    expect(o).toMatchObject({ port: 9000, host: '127.0.0.1', trustProxy: 1, deflate: false });
    expect(o.allowedOrigins).toEqual(['https://play.example.com', 'https://staging.example.com']);
    expect(o.server?.maxPlayers).toBe(3);
    expect(o.server?.timing?.disconnectGraceTicks).toBe(1200);
  });
});

describe('the real host', () => {
  let host: RunningHost | null = null;
  afterEach(async () => {
    await host?.close();
    host = null;
  });

  const open = (port: number, headers: Record<string, string> = {}): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/mp`, { headers });
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });

  it('/health reports what an operator needs', async () => {
    host = await startHost({ port: 0, server: { allowVersus: false, maxPlayers: 4 }, version: 'abc123' });
    const body = (await (await fetch(`http://127.0.0.1:${host.port}/health`)).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, version: 'abc123', modes: ['coop'], maxPlayers: 4, rooms: 0, sessions: 0, players: 0, roomFaults: 0 });
    for (const key of ['uptimeS', 'tick', 'tickMs', 'loopLagMs', 'rssMb', 'lateRuns', 'droppedTicks']) expect(body).toHaveProperty(key);
    expect((body.tickMs as { budget: number }).budget).toBeCloseTo(16.67, 1);
  });

  it('behind one trusted proxy, the per-IP limit counts players, not the proxy', async () => {
    host = await startHost({ port: 0, maxPerIp: 2, trustProxy: 1 });
    const sockets: WebSocket[] = [];
    // Four different players arriving through one proxy (same socket address, different X-Forwarded-For): all welcome.
    for (let i = 1; i <= 4; i++) sockets.push(await open(host.port, { 'x-forwarded-for': `203.0.113.${i}` }));
    // A fifth from an address that already holds two connections is refused.
    sockets.push(await open(host.port, { 'x-forwarded-for': '203.0.113.1' }));
    await expect(open(host.port, { 'x-forwarded-for': '203.0.113.1' })).rejects.toThrow(/429/);
    // A client that forges a longer chain cannot pick its address: only the proxy's own entry counts.
    await expect(open(host.port, { 'x-forwarded-for': '9.9.9.9, 203.0.113.1' })).rejects.toThrow(/429/);
    for (const s of sockets) s.close();
  });

  it('without the setting, every player behind a proxy shares one address, so the limit bites at once (the failure the setting exists for)', async () => {
    host = await startHost({ port: 0, maxPerIp: 2 });
    const a = await open(host.port, { 'x-forwarded-for': '203.0.113.1' });
    const b = await open(host.port, { 'x-forwarded-for': '203.0.113.2' });
    await expect(open(host.port, { 'x-forwarded-for': '203.0.113.3' })).rejects.toThrow(/429/);
    a.close();
    b.close();
  });

  it('a message that makes the server throw closes that connection and nothing else', async () => {
    host = await startHost({ port: 0 });
    const good = await open(host.port);
    const bad = await open(host.port);
    const welcomed = (ws: WebSocket): Promise<void> =>
      new Promise((resolve) => ws.on('message', (d) => JSON.parse(d.toString()).t === 'welcome' && resolve()));
    const w = Promise.all([welcomed(good), welcomed(bad)]);
    for (const ws of [good, bad]) ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Ada' }));
    await w;
    const closed = new Promise<number>((resolve) => bad.once('close', (code) => resolve(code)));
    // Make this one session's handler throw.
    const original = host.game.dispatch.bind(host.game);
    let first = true;
    host.game.dispatch = (session, message) => {
      if (first && message.t === 'ping') {
        first = false;
        throw new Error('boom');
      }
      return original(session, message);
    };
    bad.send(JSON.stringify({ t: 'ping', c: 1 }));
    expect(await closed).toBe(1011);
    // The other connection still works.
    const pong = new Promise<void>((resolve) => good.on('message', (d) => JSON.parse(d.toString()).t === 'pong' && resolve()));
    good.send(JSON.stringify({ t: 'ping', c: 2 }));
    await pong;
    good.close();
  });
});

describe('which server the client connects to', () => {
  const at = (search: string) => ({ protocol: 'https:', hostname: 'djblackett.github.io', search });
  const built = 'wss://mp-staging.example.com/mp';

  it('a release build with its own server ignores ?mp=, so a link cannot send players elsewhere', () => {
    expect(multiplayerUrl(at('?mp=wss://evil.example/mp'), built, false)).toBe(built);
    expect(multiplayerUrl(at('?room=ABCD'), built, false)).toBe(built);
  });

  it('development builds, and builds with no server of their own, still take ?mp=', () => {
    expect(multiplayerUrl(at('?mp=ws://127.0.0.1:9000/mp'), built, true)).toBe('ws://127.0.0.1:9000/mp');
    expect(multiplayerUrl(at('?mp=ws://127.0.0.1:9000/mp'), undefined, false)).toBe('ws://127.0.0.1:9000/mp');
    expect(multiplayerUrl({ protocol: 'http:', hostname: '192.168.1.5', search: '' }, undefined, false)).toBe('ws://192.168.1.5:8790/mp');
  });

  it('only ws:// and wss:// addresses count as an override', () => {
    expect(multiplayerUrl(at('?mp=javascript:alert(1)'), undefined, true)).toBe('wss://djblackett.github.io:8790/mp');
  });
});

describe('guessing room codes', () => {
  it('a few wrong codes cost nothing, and any number of right ones', () => {
    const l = lobby(1, 'coop');
    const guest = new FakeClient(l.server);
    guest.hello('Eve');
    for (const wrong of ['AAAA', 'BBBB', 'CCCC']) guest.send({ t: 'join', code: wrong });
    expect(guest.errors().filter((e) => e === 'room_not_found')).toHaveLength(3);
    expect(guest.closedWith).toBeNull();
    guest.send({ t: 'join', code: l.code });
    expect(guest.session.room).not.toBeNull();
  });

  it('a connection that keeps guessing is closed long before it could walk the code space', () => {
    const server = makeServer();
    const guesser = new FakeClient(server);
    guesser.hello('Eve');
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    let tries = 0;
    for (let i = 0; i < 100 && !guesser.closedWith; i++) {
      guesser.send({ t: 'join', code: `${letters[i % 24]}${letters[(i * 7) % 24]}${letters[(i * 5) % 24]}${letters[(i * 11) % 24]}` });
      tries++;
    }
    expect(guesser.closedWith).not.toBeNull();
    expect(tries).toBeLessThan(40);
  });
});
