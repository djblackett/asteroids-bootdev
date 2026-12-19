/**
 * The packet layer: real packets on each player's own link, impaired by netem through the privileged helper
 * (lab/packet/hh-netlab, docs/multiplayer-packet-lab.md), and what the kernel saw of them.
 *
 * Nothing here is privileged. The lab runs inside the helper's network namespace as an ordinary user and asks the helper, through
 * `sudo -n`, to change a link or to read the counters it cannot read from inside: the client ends of the connections and the
 * queues outside.
 */
import { execFile } from 'node:child_process';
import type { Direction, Link, PlayerKey } from '../shared/conditions';

export const HELPER = '/usr/local/sbin/hh-netlab';

/** Applies netem settings to one player's link in one direction. Calls are queued and carried out in order. */
export interface PacketControl {
  impair(player: PlayerKey, dir: Direction, settings: string[]): void;
  /** Resolves once every queued change has been carried out. */
  idle(): Promise<void>;
}

/** The helper's `impair` settings for a link (empty: clean). A blackout loses everything, whatever else is set. */
export function netemSettings(link: Link, blackout: boolean): string[] {
  if (blackout) return ['loss=100'];
  const out: string[] = [];
  if (link.latencyMs) out.push(`delay=${Math.round(link.latencyMs)}`);
  if (link.jitterMs) out.push(`jitter=${Math.round(link.jitterMs)}`);
  if (link.lossPct) {
    out.push(`loss=${+link.lossPct.toFixed(3)}`);
    if (link.burst > 1) out.push(`burst=${+link.burst.toFixed(3)}`);
  }
  if (link.bandwidthKbps) out.push(`rate=${Math.round(link.bandwidthKbps)}`);
  return out;
}

export type Run = (args: string[]) => Promise<string>;

/** Runs the installed helper through sudo, never asking for a password. */
export const runHelper: Run = (args) =>
  new Promise((resolve, reject) => {
    execFile('sudo', ['-n', HELPER, ...args], { timeout: 15_000, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`hh-netlab ${args.join(' ')}: ${(stderr || error.message).trim()}`));
      else resolve(stdout);
    });
  });

export class HelperControl implements PacketControl {
  private queue: Promise<void> = Promise.resolve();
  /** How long the last change took to reach the kernel (ms). */
  lastApplyMs = 0;

  constructor(
    private readonly run: Run = runHelper,
    private readonly log: (line: string) => void = () => undefined,
  ) {}

  impair(player: PlayerKey, dir: Direction, settings: string[]): void {
    this.queue = this.queue.then(async () => {
      const started = performance.now();
      try {
        await this.run(['impair', player, dir, ...settings]);
      } catch (e) {
        this.log(`packet layer: ${e instanceof Error ? e.message : String(e)}`);
      }
      this.lastApplyMs = performance.now() - started;
    });
  }

  idle(): Promise<void> {
    return this.queue;
  }
}

// --- what the kernel saw ---------------------------------------------------------------------------------------------------------

export interface QueueCounters {
  /** Packets the netem queue sent on (counted in wire segments), the bytes, and packets it dropped (lost). */
  packets: number;
  bytes: number;
  drops: number;
  /** Packets waiting in it now. */
  backlog: number;
}

export interface TcpSocket {
  /** `client`: the edge relay's end, outside (it sends what goes up). `server`: the lab's end, inside (it sends what goes down). */
  side: 'client' | 'server';
  player: PlayerKey | null;
  /** Local and peer address:port, to follow one connection from sample to sample. */
  id: string;
  rttMs: number | null;
  rttVarMs: number | null;
  rtoMs: number | null;
  /** Retransmitted segments over the connection's life, and data segments sent. */
  retrans: number;
  dataSegsOut: number;
  bytesRetrans: number;
  bytesSent: number;
  /** In exponential retransmission backoff (an RTO fired and nothing has been acknowledged since). */
  backoff: number;
  /**
   * The kernel's send queue: bytes written by the application and not yet acknowledged (`Send-Q`), and of those the ones not
   * yet sent at all (`notsent`, 0 when ss leaves it out). Neither is visible to Node.
   */
  sendQ: number;
  notsent: number;
}

export interface HelperStats {
  /** The helper's clock (ms since the epoch). */
  at: number;
  /** Per player: the netem queue for each direction. */
  queues: Partial<Record<PlayerKey, Record<Direction, QueueCounters>>>;
  sockets: TcpSocket[];
}

const PLAYER_OF_SUBNET: Record<string, PlayerKey> = { '1': 'p1', '2': 'p2', '3': 'p3', '4': 'p4' };

/** The player whose link an address of 10.231.N.x is on. */
const playerOf = (address: string): PlayerKey | null => {
  const m = /^10\.231\.(\d+)\./.exec(address);
  return m ? (PLAYER_OF_SUBNET[m[1] as string] ?? null) : null;
};

const num = (text: string | undefined): number => (text === undefined ? 0 : Number(text));

/**
 * `ss -tinH` output: one line per socket followed by an indented info line (sometimes joined onto one). Only the fields the lab
 * uses are read; anything unfamiliar is ignored.
 */
export function parseSs(text: string, side: TcpSocket['side']): TcpSocket[] {
  const sockets: TcpSocket[] = [];
  // Each socket starts with its queue sizes and two addresses; its details follow until the next socket.
  const pattern = /(\d+)\s+(\d+)\s+(\d+\.\d+\.\d+\.\d+:\d+)\s+(\d+\.\d+\.\d+\.\d+:\d+)/g;
  const starts: Array<{ index: number; sendQ: number; local: string; peer: string }> = [];
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) starts.push({ index: m.index + m[0].length, sendQ: Number(m[2]), local: m[3] as string, peer: m[4] as string });
  starts.forEach((start, i) => {
    const info = text.slice(start.index, starts[i + 1]?.index ?? text.length);
    const field = (re: RegExp): RegExpExecArray | null => re.exec(info);
    const rtt = field(/\brtt:([\d.]+)\/([\d.]+)/);
    const retrans = field(/\bretrans:\d+\/(\d+)/);
    sockets.push({
      side,
      // The client end dials the player's address inside; the server end is that address.
      player: playerOf(side === 'client' ? start.peer.split(':')[0] as string : start.local.split(':')[0] as string),
      id: `${start.local}>${start.peer}`,
      rttMs: rtt ? Number(rtt[1]) : null,
      rttVarMs: rtt ? Number(rtt[2]) : null,
      rtoMs: (() => {
        const m = field(/\brto:([\d.]+)/);
        return m ? Number(m[1]) : null;
      })(),
      retrans: retrans ? Number(retrans[1]) : 0,
      dataSegsOut: num(field(/\bdata_segs_out:(\d+)/)?.[1]),
      bytesRetrans: num(field(/\bbytes_retrans:(\d+)/)?.[1]),
      bytesSent: num(field(/\bbytes_sent:(\d+)/)?.[1]),
      backoff: num(field(/\bbackoff:(\d+)/)?.[1]),
      sendQ: start.sendQ,
      notsent: num(field(/\bnotsent:(\d+)/)?.[1]),
    });
  });
  return sockets;
}

/** The helper's `stats` output: sections headed `@@ <what>`. */
export function parseStats(text: string): HelperStats {
  const stats: HelperStats = { at: 0, queues: {}, sockets: [] };
  const sections = text.split(/^@@ /m).slice(1);
  for (const section of sections) {
    const newline = section.indexOf('\n');
    const head = (newline < 0 ? section : section.slice(0, newline)).trim();
    const body = newline < 0 ? '' : section.slice(newline + 1);
    const words = head.split(/\s+/);
    if (words[0] === 'time') stats.at = Number(words[1]);
    else if (words[0] === 'qdisc' && (words[1] === 'up' || words[1] === 'down') && /^p[1-4]$/.test(words[2] ?? '')) {
      const player = words[2] as PlayerKey;
      let row: Record<string, unknown> = {};
      try {
        row = (JSON.parse(body.trim() || '[]') as Array<Record<string, unknown>>)[0] ?? {};
      } catch {
        /* an empty or partial section counts as zero */
      }
      const queues = (stats.queues[player] ??= { up: zero(), down: zero() });
      queues[words[1]] = { packets: num(String(row.packets ?? 0)), bytes: num(String(row.bytes ?? 0)), drops: num(String(row.drops ?? 0)), backlog: num(String(row.qlen ?? 0)) };
    } else if (words[0] === 'ss' && (words[1] === 'client' || words[1] === 'server')) {
      stats.sockets.push(...parseSs(body, words[1]));
    }
  }
  return stats;
}

const zero = (): QueueCounters => ({ packets: 0, bytes: 0, drops: 0, backlog: 0 });

/** What one player's link did between two readings: the observed impairment, next to the configured one. */
export interface LinkDelta {
  /** Packets sent on and lost, each direction (netem's own count). */
  upPackets: number;
  upDrops: number;
  downPackets: number;
  downDrops: number;
  /** TCP: data segments sent and retransmitted by the client end (up) and the server end (down). */
  upSegments: number;
  upRetrans: number;
  downSegments: number;
  downRetrans: number;
  /** The server end's smoothed round-trip time at the second reading, and its retransmission timeout (ms). */
  rttMs: number | null;
  rtoMs: number | null;
  /** Either end in retransmission backoff at the second reading. */
  backoff: boolean;
  /** Packets waiting in the down queue at the second reading. */
  downBacklog: number;
  /** Bytes netem sent on, each direction (wire bytes: IP and TCP headers included). */
  upWireBytes: number;
  downWireBytes: number;
  /** The server end's kernel send queue at the second reading (bytes), and the part of it not yet sent. */
  downSendQ: number;
  downNotsent: number;
}

/** Counters only ever grow on one connection; a connection that is new since the first reading counts from zero. */
export function linkDeltas(before: HelperStats, after: HelperStats): Partial<Record<PlayerKey, LinkDelta>> {
  const out: Partial<Record<PlayerKey, LinkDelta>> = {};
  const earlier = new Map(before.sockets.map((s) => [`${s.side} ${s.id}`, s]));
  for (const [key, q] of Object.entries(after.queues) as Array<[PlayerKey, Record<Direction, QueueCounters>]>) {
    const b = before.queues[key] ?? { up: zero(), down: zero() };
    const grow = (now: number, then: number): number => Math.max(0, now - then);
    const delta: LinkDelta = {
      upPackets: grow(q.up.packets, b.up.packets),
      upDrops: grow(q.up.drops, b.up.drops),
      downPackets: grow(q.down.packets, b.down.packets),
      downDrops: grow(q.down.drops, b.down.drops),
      upSegments: 0,
      upRetrans: 0,
      downSegments: 0,
      downRetrans: 0,
      rttMs: null,
      rtoMs: null,
      backoff: false,
      downBacklog: q.down.backlog,
      upWireBytes: grow(q.up.bytes, b.up.bytes),
      downWireBytes: grow(q.down.bytes, b.down.bytes),
      downSendQ: 0,
      downNotsent: 0,
    };
    for (const s of after.sockets.filter((x) => x.player === key)) {
      const was = earlier.get(`${s.side} ${s.id}`);
      const segments = s.dataSegsOut - (was?.dataSegsOut ?? 0);
      const retrans = s.retrans - (was?.retrans ?? 0);
      if (s.side === 'client') {
        delta.upSegments += Math.max(0, segments);
        delta.upRetrans += Math.max(0, retrans);
      } else {
        delta.downSegments += Math.max(0, segments);
        delta.downRetrans += Math.max(0, retrans);
        if (s.rttMs !== null) delta.rttMs = Math.max(delta.rttMs ?? 0, s.rttMs);
        if (s.rtoMs !== null) delta.rtoMs = Math.max(delta.rtoMs ?? 0, s.rtoMs);
        delta.downSendQ += s.sendQ;
        delta.downNotsent += s.notsent;
      }
      if (s.backoff > 0) delta.backoff = true;
    }
    out[key] = delta;
  }
  return out;
}

/** Reads the helper's counters every `everyMs` and hands each interval's deltas on. */
export class LinkMonitor {
  private last: HelperStats | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(
    private readonly onDelta: (deltas: Partial<Record<PlayerKey, LinkDelta>>, seconds: number) => void,
    private readonly run: Run = runHelper,
    private readonly log: (line: string) => void = () => undefined,
  ) {}

  start(everyMs = 2000): void {
    this.timer = setInterval(() => void this.sample(), everyMs);
    void this.sample();
  }

  async sample(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = parseStats(await this.run(['stats']));
      if (this.last) this.onDelta(linkDeltas(this.last, now), (now.at - this.last.at) / 1000);
      this.last = now;
    } catch (e) {
      this.log(`packet counters: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.busy = false;
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
