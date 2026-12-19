/** The lab's side of docs/multiplayer-congestion.md: direct connections, one netem change per step, and what the report says. */
import { afterEach, describe, expect, it } from 'vitest';
import { DEFLATE, startHost, type RunningHost } from '../../multiplayer/server';
import { NO_INPUT } from '../../src/core/player';
import { NetConnection } from '../../src/net/client/connection';
import { OnlineGame } from '../../src/net/client/onlineGame';
import type { OutboundStats, OutboundView } from '../../src/net/server/outbound';
import { emptySample } from '../shared/measure';
import { DIRECT_ONLY_PACKET, Network } from '../server/network';
import { linkDeltas, parseSs, parseStats, type PacketControl } from '../server/packet';
import { FRESH_AGE_MS, Recorder, reportMarkdown } from '../server/recorder';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const recording = (): PacketControl & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, impair: (p, dir, settings) => void calls.push(`${p} ${dir} ${settings.join(' ')}`.trim()), idle: async () => undefined };
};

describe('direct mode', () => {
  it('hands each player connection to the game server itself, counts its bytes, and still cuts it', async () => {
    const host: RunningHost = await startHost({ port: 0, host: '127.0.0.1', server: { timing: { countdownTicks: 5 } } });
    const network = await Network.start({ upstream: host.url, direct: (socket) => void host.http.emit('connection', socket), packet: recording() });
    cleanups.push(() => host.close(), () => network.close());
    const conn = new NetConnection({ url: network.url('p1'), name: 'Direct' });
    const game = new OnlineGame(conn);
    cleanups.push(() => {
      game.dispose();
      conn.close();
    });
    await conn.connect();
    expect(conn.snapshotAcks).toBe(true);
    game.create('coop', false);
    let last = performance.now();
    const loop = setInterval(() => {
      const now = performance.now();
      game.update((now - last) / 1000, () => NO_INPUT);
      last = now;
    }, 8);
    cleanups.push(() => clearInterval(loop));
    const until = Date.now() + 5000;
    while (!game.room && Date.now() < until) await sleep(10);
    game.start();
    await sleep(1000);
    // The server's own socket: its peer is the player, not a relay on the loopback address.
    const [session] = host.game.sessions;
    expect(session?.outbound.view().feedback).toBe(true);
    const bytes = network.counters('p1');
    expect(bytes.downBytes).toBeGreaterThan(2000);
    expect(bytes.upBytes).toBeGreaterThan(200);
    // Only the packet layer: nothing else sits in the path.
    expect(() => network.apply({ type: 'net', targets: ['p1'], layer: 'message', dirs: ['down'], patch: { latencyMs: 10 } })).toThrow(DIRECT_ONLY_PACKET);
    expect(() => network.apply({ type: 'stall', targets: ['p1'], seconds: 1, dirs: ['down'] })).toThrow(DIRECT_ONLY_PACKET);
    const states: string[] = [];
    conn.onState((s) => states.push(s));
    network.apply({ type: 'drop', targets: ['p1'], seconds: 0.2 });
    const cutUntil = Date.now() + 3000;
    while (!states.includes('reconnecting') && Date.now() < cutUntil) await sleep(10);
    expect(states).toContain('reconnecting');
    // Counted across connections: the closed one's bytes stay in the total.
    expect(network.counters('p1').downBytes).toBeGreaterThanOrEqual(bytes.downBytes);
  }, 20_000);

  it('the message proxy offers the browser the server\'s own compression', async () => {
    const host = await startHost({ port: 0, host: '127.0.0.1' });
    const network = await Network.start({ upstream: host.url, deflate: DEFLATE });
    cleanups.push(() => host.close(), () => network.close());
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(network.url('p1'), { perMessageDeflate: true });
    cleanups.push(() => ws.terminate());
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    expect(ws.extensions).toContain('permessage-deflate');
  });
});

describe('a tour step changes the packet layer once', () => {
  it('sends the settings it ends with, never a clean link in between (which would empty netem\'s queue)', async () => {
    const packet = recording();
    const network = await Network.start({ upstream: 'ws://127.0.0.1:1/mp', packet });
    cleanups.push(() => network.close());
    network.apply({ type: 'clear', targets: ['p1', 'p2', 'p3', 'p4'] });
    network.apply({ type: 'net', targets: ['p1'], layer: 'packet', dirs: ['down'], patch: { latencyMs: 40, bandwidthKbps: 96 } });
    packet.calls.length = 0;
    network.transaction(() => {
      network.apply({ type: 'clear', targets: ['p1', 'p2', 'p3', 'p4'] });
      network.apply({ type: 'net', targets: ['p1'], layer: 'packet', dirs: ['down'], patch: { latencyMs: 40, bandwidthKbps: 2000 } });
    });
    expect(packet.calls).toEqual(['p1 down delay=40 rate=2000']);
    // Outside a transaction each change goes at once, as before.
    network.apply({ type: 'clear', targets: ['p1'] });
    expect(packet.calls.at(-1)).toBe('p1 down');
  });
});

describe('the kernel\'s queues', () => {
  it('reads each socket\'s send queue and unsent bytes, and netem\'s wire bytes', () => {
    const [s] = parseSs('0      149896 10.231.2.2:9102 10.231.2.1:43084\n\t cubic rto:1324 rtt:689.8/26.3 data_segs_out:107 notsent:65160 retrans:0/2', 'server');
    expect(s).toMatchObject({ sendQ: 149896, notsent: 65160, player: 'p2' });
    const stats = (bytes: number, sendQ: number) =>
      parseStats(`@@ time 1
@@ qdisc down p2
[{"kind":"netem","bytes":${bytes},"packets":10,"drops":0,"qlen":7}]
@@ qdisc up p2
[{"kind":"netem","bytes":500,"packets":10,"drops":0,"qlen":0}]
@@ ss server
0      ${sendQ} 10.231.2.2:9102 10.231.2.1:43084
\t cubic rto:204 rtt:40/2 data_segs_out:20 notsent:100
@@ end
`);
    const d = linkDeltas(stats(1000, 0), stats(13_500, 30_000)).p2;
    expect(d).toMatchObject({ downWireBytes: 12_500, upWireBytes: 0, downSendQ: 30_000, downNotsent: 100, downBacklog: 7 });
  });
});

describe('the report on congestion', () => {
  const view = (over: Partial<OutboundView> = {}): OutboundView => ({
    stats: {} as OutboundStats,
    intervalTicks: 2,
    baseRttMs: 40,
    queueMs: 5,
    inflightMs: 30,
    inflight: 1,
    inflightBytes: 400,
    deliveryKbps: 90,
    bufferedBytes: 0,
    feedback: true,
    ...over,
  });
  const delta = (over: Partial<OutboundStats> = {}): OutboundStats => ({
    offered: 15, sent: 15, superseded: 0, heldBySocket: 0, heldByWindow: 0, heldByRate: 0, probes: 0, drains: 0, snapshotBytes: 27_000, reliableBytes: 0, acks: 15, slowdowns: 0, speedups: 0, ...over,
  });

  it('times recovery from the start of the step: fresh once every snapshot stayed young for two seconds', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('Recovery', 'clean', 0);
    const ages = [9000, 6000, 3000, 900, 200, 150, 100, 400, 100, 100, 100, 100, 100, 100];
    for (const age of ages) {
      now += 500;
      r.addSample('p1', { ...emptySample(), frameMs: Array(30).fill(16.7), snapshotAgeMs: [age / 2, age] });
    }
    const p1 = r.report('t', {}).steps[0]!.players.p1;
    // Fresh from the ninth sample (it covers 4.0 to 4.5 s), held for 2 s; the 400 ms sample broke the first spell.
    expect(p1).toMatchObject({ ageAtStartMs: 9000, ageAtEndMs: 100, snapshotAgeMaxMs: 9000, freshAfterMs: 4000, stillStale: false });
    expect(FRESH_AGE_MS).toBe(300);
    expect(reportMarkdown(r.report('t', {}))).toMatch(/9000 \(inherited\)/);
  });

  it('says never when a client stayed stale, and gives the step\'s length as a floor', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('Collapse', 'bw', 0);
    for (let i = 0; i < 10; i++) {
      now += 500;
      r.addSample('p1', { ...emptySample(), frameMs: [16], snapshotAgeMs: [1000 + i * 500] });
    }
    const p1 = r.report('t', {}).steps[0]!.players.p1;
    expect(p1).toMatchObject({ stillStale: true, freshAfterMs: 5000 });
    expect(reportMarkdown(r.report('t', {}))).toMatch(/never \(5000\+\)/);
  });

  it('adds up what the server\'s outbound queue did for the player', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('Limited', 'bw', 0);
    for (let i = 0; i < 4; i++) {
      now += 500;
      r.addOutbound('p1', delta({ offered: 15, sent: 5, superseded: 10, snapshotBytes: 9000, drains: i === 3 ? 1 : 0 }), view({ intervalTicks: i < 1 ? 6 : 12, queueMs: 150, inflightMs: 400 + i, bufferedBytes: 512 * i }));
    }
    const p1 = r.report('t', {}).steps[0]!.players.p1;
    expect(p1).toMatchObject({
      outSnapshotsPerSec: 10,
      outSupersededPct: 66.7,
      outIntervalP50Ticks: 12,
      outIntervalMaxTicks: 12,
      outQueueP95Ms: 150,
      outInflightMaxMs: 403,
      outBufferedMaxKiB: 1.5,
      outAppKbps: 144,
      outDrains: 1,
    });
    // A player the server said nothing about has no figures, not zeros.
    expect(r.report('t', {}).steps[0]!.players.p2.outSnapshotsPerSec).toBeNull();
  });
});
