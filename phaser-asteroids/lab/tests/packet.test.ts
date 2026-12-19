import { describe, expect, it } from 'vitest';
import { parseCommand } from '../shared/commands';
import { cleanConditions, cleanLink, summaryText } from '../shared/conditions';
import { Network, NO_PACKET_LAYER } from '../server/network';
import { HelperControl, linkDeltas, netemSettings, parseSs, parseStats, type PacketControl } from '../server/packet';
import { loadTours, variantLine } from '../server/tours';
// @ts-expect-error: a plain ES module without types
import { parseMapping } from '../packet/edge.mjs';
// @ts-expect-error: a plain ES module without types
import { compact, identify, pool, summarize, variantOrder } from '../packet/summarize.mjs';

/** Real `hh-netlab stats` output (trimmed), read during a rate-limited transfer on p2. */
const STATS = `@@ time 1765987000000
@@ qdisc up p2
[{"kind":"netem","handle":"803c:","root":true,"refcnt":2,"options":{"limit":1000},"bytes":116760,"packets":80,"drops":0,"overlimits":0,"requeues":0,"backlog":42392,"qlen":28}]

@@ qdisc down p2
[{"kind":"netem","handle":"803d:","root":true,"refcnt":2,"options":{"limit":1000},"bytes":4340,"packets":66,"drops":1,"overlimits":0,"requeues":0,"backlog":66,"qlen":1}]

@@ link up p2
[]
@@ ss client
0      149896 10.231.2.1:43084 10.231.2.2:7301
\t cubic wscale:10,10 rto:1324 rtt:689.802/26.303 mss:1448 pmtu:1500 rcvmss:536 advmss:1448 cwnd:30 ssthresh:28 bytes_sent:154936 bytes_retrans:2896 bytes_acked:111497 segs_out:109 segs_in:66 data_segs_out:107 send 503797bps lastsnd:12 lastrcv:1916 lastack:12 retrans:0/2 delivered:78 busy:1916ms unacked:30
@@ ss server
0      0      10.231.2.2:7301 10.231.2.1:43084
\t cubic wscale:10,10 rto:244 rtt:42.514/21.257 ato:44 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:10 bytes_received:112944 segs_out:66 segs_in:80 data_segs_in:78 send 2724749bps lastsnd:1900 lastrcv:12 lastack:12 delivered:1 app_limited minrtt:42.514 snd_wnd:64512
@@ end
`;

describe('packet layer commands', () => {
  it('parses the packet layer, loss bursts and blackouts', () => {
    const net = parseCommand('net p2 down packet latency=40 loss=2 burst=3');
    expect(net.ok && net.command).toMatchObject({ type: 'net', layer: 'packet', dirs: ['down'], patch: { latencyMs: 40, lossPct: 2, burst: 3 } });
    const blackout = parseCommand('blackout p1,p3 2.5 up');
    expect(blackout.ok && blackout.command).toEqual({ type: 'blackout', targets: ['p1', 'p3'], seconds: 2.5, dirs: ['up'] });
  });

  it('keeps bursts to the packet layer and loss off the stream layer', () => {
    for (const line of ['net p1 loss=2 burst=3', 'net p1 stream latency=10 burst=2', 'net p1 packet burst=0.5', 'blackout p1', 'blackout p1 2 sideways']) {
      expect(parseCommand(line).ok, line).toBe(false);
    }
  });

  it('turns a link into the helper settings, and a blackout into total loss', () => {
    expect(netemSettings(cleanLink(), false)).toEqual([]);
    expect(netemSettings({ latencyMs: 40, jitterMs: 4, lossPct: 2, burst: 3, bandwidthKbps: 1200 }, false)).toEqual(['delay=40', 'jitter=4', 'loss=2', 'burst=3', 'rate=1200']);
    expect(netemSettings({ ...cleanLink(), burst: 3 }, false)).toEqual([]);
    expect(netemSettings({ ...cleanLink(), latencyMs: 40 }, true)).toEqual(['loss=100']);
  });

  it('describes packet conditions and blackouts', () => {
    const c = cleanConditions();
    c.p2.packet.down = { ...cleanLink(), latencyMs: 40, lossPct: 2, burst: 3 };
    c.p3.blackout.up = true;
    expect(summaryText(c)).toBe('P2: ↓ +40 ms, 2% loss in bursts of 3 [packet] | P3: BLACKOUT ↑ (all packets lost)');
  });
});

describe('the network with a packet layer', () => {
  const recording = (): PacketControl & { calls: string[] } => {
    const calls: string[] = [];
    return { calls, impair: (p, dir, settings) => void calls.push(`${p} ${dir} ${settings.join(' ')}`.trim()), idle: async () => undefined };
  };

  it('refuses packet commands outside the packet lab', async () => {
    const network = await Network.start({ upstream: 'ws://127.0.0.1:1/mp' });
    try {
      expect(() => network.apply({ type: 'net', targets: ['p1'], layer: 'packet', dirs: ['up'], patch: { latencyMs: 10 } })).toThrow(NO_PACKET_LAYER);
      expect(() => network.apply({ type: 'blackout', targets: ['p1'], seconds: 1, dirs: ['up'] })).toThrow(NO_PACKET_LAYER);
    } finally {
      await network.close();
    }
  });

  it('sends only what changed, and ends a blackout on time', async () => {
    const packet = recording();
    const timers: Array<{ at: number; fn: () => void }> = [];
    let now = 0;
    const clock = { now: () => now, setTimeout: (fn: () => void, ms: number) => timers.push({ at: now + ms, fn }), clearTimeout: () => undefined };
    const network = await Network.start({ upstream: 'ws://127.0.0.1:1/mp', packet, clock });
    try {
      network.apply({ type: 'net', targets: ['p2'], layer: 'packet', dirs: ['up', 'down'], patch: { latencyMs: 40, lossPct: 1 } });
      expect(packet.calls).toEqual(['p2 up delay=40 loss=1', 'p2 down delay=40 loss=1']);
      network.apply({ type: 'net', targets: ['p2'], layer: 'message', dirs: ['up', 'down'], patch: { latencyMs: 10 } });
      expect(packet.calls).toHaveLength(2);
      network.apply({ type: 'blackout', targets: ['p2'], seconds: 2, dirs: ['down'] });
      expect(packet.calls[2]).toBe('p2 down loss=100');
      now = 2000;
      timers.find((t) => t.at === 2000)?.fn();
      expect(packet.calls[3]).toBe('p2 down delay=40 loss=1');
      network.apply({ type: 'clear', targets: ['p2'] });
      expect(packet.calls.slice(4)).toEqual(['p2 up', 'p2 down']);
    } finally {
      await network.close();
    }
  });

  it('carries changes out in order, and reports a failure without stopping', async () => {
    const done: string[] = [];
    const logged: string[] = [];
    const control = new HelperControl(async (args) => {
      await new Promise((r) => setTimeout(r, args[1] === 'p1' ? 20 : 1));
      if (args[1] === 'p3') throw new Error('refused');
      done.push(args.slice(1).join(' '));
      return '';
    }, (line) => logged.push(line));
    control.impair('p1', 'up', ['delay=10']);
    control.impair('p3', 'up', ['delay=10']);
    control.impair('p2', 'down', []);
    await control.idle();
    expect(done).toEqual(['p1 up delay=10', 'p2 down']);
    expect(logged).toEqual(['packet layer: refused']);
  });
});

describe('reading the kernel', () => {
  it('parses the queues and both ends of each connection', () => {
    const stats = parseStats(STATS);
    expect(stats.at).toBe(1765987000000);
    expect(stats.queues.p2).toEqual({ up: { packets: 80, bytes: 116760, drops: 0, backlog: 28 }, down: { packets: 66, bytes: 4340, drops: 1, backlog: 1 } });
    const [client, server] = stats.sockets;
    expect(client).toMatchObject({ side: 'client', player: 'p2', rttMs: 689.802, rtoMs: 1324, retrans: 2, dataSegsOut: 107, bytesRetrans: 2896 });
    expect(server).toMatchObject({ side: 'server', player: 'p2', rttMs: 42.514, rtoMs: 244, retrans: 0, dataSegsOut: 0 });
  });

  it('reads ss output whether the details are on their own line or not', () => {
    const joined = parseSs('0 0 10.231.1.2:9101 10.231.1.1:5000 cubic rto:204 rtt:0.1/0.05 data_segs_out:10 retrans:0/3 backoff:2', 'server');
    expect(joined).toEqual([expect.objectContaining({ player: 'p1', retrans: 3, dataSegsOut: 10, backoff: 2 })]);
    expect(parseSs('', 'client')).toEqual([]);
  });

  it('turns two readings into what happened between them, counting a new connection from zero', () => {
    const before = parseStats(STATS);
    const after = parseStats(
      STATS.replace('"packets":66,"drops":1', '"packets":166,"drops":4')
        .replace('data_segs_out:107', 'data_segs_out:207')
        .replace('retrans:0/2', 'retrans:0/5')
        .replace('10.231.2.2:7301 10.231.2.1:43084', '10.231.2.2:7301 10.231.2.1:43090'),
    );
    expect(linkDeltas(before, after).p2).toMatchObject({ downPackets: 100, downDrops: 3, upSegments: 100, upRetrans: 3, rttMs: 42.514, backoff: false });
  });
});

describe('tour variants', () => {
  it('makes one tour per layer, leaving out what a layer cannot do', () => {
    expect(variantLine('net all {layer} latency=40 loss=2 burst=3', 'packet')).toBe('net all packet latency=40 loss=2 burst=3');
    expect(variantLine('net all {layer} latency=40 loss=2 burst=3', 'message')).toBe('net all message latency=40 loss=2');
    expect(variantLine('net all {layer} latency=40 loss=2 burst=3', 'stream')).toBe('net all stream latency=40');
    expect(variantLine('net all {layer} loss=2', 'stream')).toBeNull();
    expect(variantLine('{outage} p2 3', 'packet')).toBe('blackout p2 3');
    expect(variantLine('{outage} p2 3', 'stream')).toBe('stall p2 3');
  });

  it('marks packet variants as needing the packet lab', () => {
    const tours = loadTours(
      { name: 'x', variants: ['packet', 'stream'], steps: [{ title: 'a', seconds: 5, set: ['net all {layer} loss=1'], events: [{ at: 1, do: '{outage} all 1' }] }] },
      {},
    );
    expect(tours.map((t) => [t.name, t.requires, t.variant, t.family])).toEqual([
      ['x-packet', 'packet', 'packet', 'x'],
      ['x-stream', undefined, 'stream', 'x'],
    ]);
    expect(tours[1]?.steps[0]?.set).toEqual([]);
    expect(() => loadTours({ name: 'y', variants: ['carrier-pigeon'], steps: [] }, {})).toThrow(/variants/);
  });
});

describe('the edge relay', () => {
  it('maps a local port to a player link, and says datagrams are not done yet', () => {
    expect(parseMapping('tcp:127.0.0.1:9101=10.231.1.2:9101')).toEqual({ transport: 'tcp', listen: { host: '127.0.0.1', port: 9101 }, target: { host: '10.231.1.2', port: 9101 } });
    expect(() => parseMapping('udp:127.0.0.1:9101=10.231.1.2:9101')).toThrow(/only tcp/);
    expect(() => parseMapping('tcp:9101=10.231.1.2:9101')).toThrow(/not a mapping/);
  });
});

describe('the layer summary', () => {
  const player = (rttMeanMs: number) => ({ rttMeanMs, correctionsPerMin: rttMeanMs / 10, messagesDropped: 6, measuredFrames: 1800 });
  const step = (title: string, rtt: number, disturbed = false) => ({
    title,
    conditions: `${title} conditions`,
    measuredSeconds: 30,
    host: { disturbed },
    players: { p1: player(rtt), p2: player(rtt), p3: player(rtt + 20), p4: player(rtt + 20) },
  });
  const report = (name: string, ...steps: ReturnType<typeof step>[]) => ({ name, steps });

  it('pools runs by tour and layer, leaving disturbed steps out', () => {
    expect(identify({ name: 'release-ladder-stream-bounded-catchup-hybrid' })).toEqual({ family: 'release-ladder', variant: 'stream' });
    expect(identify({ name: 'release-stress-packet-bounded-catchup-hybrid-fresh' })).toEqual({ family: 'release-stress', variant: 'packet fresh' });
    expect(identify({ name: 'release-stress-packet-bounded-catchup-hybrid-legacy-nodeflate-proxied' })).toEqual({ family: 'release-stress', variant: 'packet legacy nodeflate proxied' });
    expect(variantOrder(['message', 'packet fresh', 'packet legacy nodeflate', 'packet', 'packet legacy'])).toEqual(['packet', 'packet legacy nodeflate', 'packet legacy', 'packet fresh', 'message']);
    const table = pool([
      report('ladder-packet-bounded-catchup-hybrid', step('A', 40), step('B', 100)),
      report('ladder-packet-bounded-catchup-hybrid', step('A', 60), step('B', 900, true)),
      report('ladder-message-bounded-catchup-hybrid', step('A', 30), step('B', 80)),
    ]);
    const a = table.get('ladder').get('A');
    // Every player of every run is a sample; the range is of each run's own mean.
    expect(summarize(a.get('packet'), 'rttMeanMs')).toEqual({ mean: 60, min: 50, max: 70, runs: 2 });
    expect(summarize(a.get('packet'), 'messagesLostPerMin')).toMatchObject({ mean: 12 });
    const b = table.get('ladder').get('B').get('packet');
    expect(b.disturbed).toBe(1);
    // A window that drew nothing counts as disturbed even when the report did not say so.
    const hidden = step('A', 40);
    hidden.players.p2.measuredFrames = 0;
    expect(pool([report('x-packet-bounded-catchup-hybrid', hidden)]).get('x').get('A').get('packet').disturbed).toBe(1);
    expect(summarize(b, 'rttMeanMs')).toMatchObject({ mean: 110, runs: 1 });

    const text = compact(table);
    expect(text).toContain('| A | packet | 2 | 60.0 [50.0–70.0] |');
    expect(text).toContain('| B | packet | 1 (+1d) | 110 |');
    expect(text.indexOf('| A | message |')).toBeGreaterThan(text.indexOf('| A | packet |'));
  });
});
