/** Real clients, the real server and both proxies over real sockets: what is configured is what the clients get. */
import { afterEach, describe, expect, it } from 'vitest';
import { startHost, type RunningHost } from '../../multiplayer/server';
import { NO_INPUT } from '../../src/core/player';
import { NetConnection } from '../../src/net/client/connection';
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

let host: RunningHost | null = null;
let network: Network | null = null;
let loop: ReturnType<typeof setInterval> | null = null;
const clients: Array<{ conn: NetConnection; game: OnlineGame; states: string[] }> = [];

afterEach(async () => {
  if (loop) clearInterval(loop);
  for (const c of clients.splice(0)) {
    c.game.dispose();
    c.conn.close();
  }
  await network?.close();
  await host?.close();
});

const run = (line: string): void => {
  const parsed = parseCommand(line);
  if (!parsed.ok) throw new Error(parsed.error);
  network!.apply(parsed.command as NetCommand);
};

async function twoPlaying() {
  host = await startHost({ port: 0, host: '127.0.0.1', server: { seed: 3, timing: { countdownTicks: 3 } } });
  network = await Network.start({ upstream: host.url, seed: 3 });
  for (const [i, name] of ['Alpha', 'Bravo'].entries()) {
    const conn = new NetConnection({ url: network.url(i === 0 ? 'p1' : 'p2'), name });
    const states: string[] = [];
    conn.onState((s) => states.push(s));
    await conn.connect();
    clients.push({ conn, game: new OnlineGame(conn), states });
  }
  const [a, b] = clients as [(typeof clients)[0], (typeof clients)[0]];
  a.game.create('coop', true);
  await waitFor('a room', () => !!a.game.room);
  b.game.join(a.game.room!.code);
  await waitFor('two members', () => a.game.room?.members.length === 2);
  a.game.start();
  let last = performance.now();
  loop = setInterval(() => {
    const now = performance.now();
    for (const c of clients) c.game.update((now - last) / 1000, () => NO_INPUT);
    last = now;
  }, 8);
  await waitFor('snapshots', () => clients.every((c) => c.game.snapshotsReceived > 10));
  return { a, b };
}

/** One ping's round trip through the chain. */
function ping(conn: NetConnection): Promise<number> {
  return new Promise((resolve) => {
    const sent = performance.now();
    const mark = -Math.random();
    const stop = conn.on((m) => {
      if (m.t === 'pong' && m.c === mark) {
        stop();
        resolve(performance.now() - sent);
      }
    });
    conn.send({ t: 'ping', c: mark });
  });
}

describe('the impaired network', () => {
  it('delays one player and leaves the other alone, on either layer', async () => {
    const { a, b } = await twoPlaying();
    for (const layer of ['message', 'stream']) {
      run(`net p1 ${layer} latency=150`);
      expect(await ping(a.conn)).toBeGreaterThanOrEqual(295);
      expect(await ping(b.conn)).toBeLessThan(150);
      run('clear');
      await sleep(400); // what was already in flight still arrives when it was going to
    }
    expect(await ping(a.conn)).toBeLessThan(150);
  });

  it('loses snapshots and inputs, never the rest of the protocol', async () => {
    const { a, b } = await twoPlaying();
    run('net p1 loss=100');
    await sleep(300);
    const before = a.game.snapshotsReceived;
    const other = b.game.snapshotsReceived;
    await sleep(400);
    expect(a.game.snapshotsReceived).toBe(before);
    expect(b.game.snapshotsReceived).toBeGreaterThan(other + 5);
    expect(await ping(a.conn)).toBeLessThan(150);
    // With every snapshot lost the client acknowledges none, and the
    // server's window shuts after a few and sends only a probe every 500 ms (docs/multiplayer-congestion.md).
    expect(network!.counters('p1').downDropped).toBeGreaterThanOrEqual(2);
  });

  it('stalls a connection without closing it', async () => {
    const { a } = await twoPlaying();
    run('stall p1 0.6');
    await sleep(100);
    const held = a.game.snapshotsReceived;
    await sleep(300);
    expect(a.game.snapshotsReceived).toBe(held);
    await waitFor('the stall to end', () => a.game.snapshotsReceived > held + 10);
    expect(a.states).not.toContain('reconnecting');
  });

  it('cuts a connection, refuses it for a while, and lets the client resume its seat', async () => {
    const { a, b } = await twoPlaying();
    const id = a.conn.id;
    run('drop p1 1');
    await waitFor('the client to notice', () => a.conn.state === 'reconnecting');
    await waitFor('the other to see it', () => b.game.room!.members.some((m) => !m.connected));
    await waitFor('the resume', () => a.conn.state === 'open' && b.game.room!.members.every((m) => m.connected));
    expect(a.conn.id).toBe(id);
    expect(a.conn.resumed).toBe(true);
    const after = a.game.snapshotsReceived;
    await waitFor('snapshots again', () => a.game.snapshotsReceived > after + 5);
  });
});
