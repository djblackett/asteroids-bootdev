/**
 * The lab's model of network conditions. Pure data and text: used by the lab server (to shape traffic) and by the console page
 * (to describe it).
 *
 * Three layers can be impaired, and they are not the same thing (see docs/multiplayer-lab.md):
 *   message: whole WebSocket messages are delayed, dropped or rate-limited by an application-level proxy. Loss here never happens
 *            to a real TCP connection; it tests what the protocol does when a message is simply missing.
 *   stream:  the TCP byte stream itself is delayed, throttled, stalled or reset. No packet loss: a user-space proxy cannot drop
 *            packets.
 *   packet:  real packets on the player's own link are delayed, lost (alone or in bursts) or rate-limited by netem, and TCP
 *            itself recovers. Only in the packet lab (docs/multiplayer-packet-lab.md), which runs the lab inside a network
 *            namespace with a link per player.
 */
export const PLAYERS = ['p1', 'p2', 'p3', 'p4'] as const;
export type PlayerKey = (typeof PLAYERS)[number];

export type Layer = 'message' | 'stream' | 'packet';
export type Direction = 'up' | 'down';
export const LAYERS: readonly Layer[] = ['message', 'stream', 'packet'];
/** The layers the lab's own proxies shape; the packet layer is the kernel's. */
export const SHAPED_LAYERS = ['message', 'stream'] as const;
export type ShapedLayer = (typeof SHAPED_LAYERS)[number];
/** `up` is client to server, `down` is server to client. */
export const DIRECTIONS: readonly Direction[] = ['up', 'down'];

export interface Link {
  /** Added one-way delay. */
  latencyMs: number;
  /** Each item's delay varies uniformly by up to this much either way. Order is always preserved, as TCP (or a FIFO queue) does. */
  jitterMs: number;
  /** Message layer: chance (percent) a snapshot or input message is dropped. Packet layer: share of packets lost. Never stream. */
  lossPct: number;
  /** Packet layer: losses come in bursts of this many packets on average (1: each packet independently). */
  burst: number;
  /** 0: unlimited. */
  bandwidthKbps: number;
}

export interface PlayerNet {
  message: Record<Direction, Link>;
  stream: Record<Direction, Link>;
  packet: Record<Direction, Link>;
  /** Nothing moves in this direction until the stall ends; the connection stays open. */
  stalled: Record<Direction, boolean>;
  /** Packet layer: every packet in this direction is lost until it ends, and TCP's retransmission timer backs off meanwhile. */
  blackout: Record<Direction, boolean>;
  /** The connection is torn down and reconnects are refused. */
  cut: boolean;
}

export type Conditions = Record<PlayerKey, PlayerNet>;

export const cleanLink = (): Link => ({ latencyMs: 0, jitterMs: 0, lossPct: 0, burst: 1, bandwidthKbps: 0 });

export const cleanPlayer = (): PlayerNet => ({
  message: { up: cleanLink(), down: cleanLink() },
  stream: { up: cleanLink(), down: cleanLink() },
  packet: { up: cleanLink(), down: cleanLink() },
  stalled: { up: false, down: false },
  blackout: { up: false, down: false },
  cut: false,
});

export const cleanConditions = (): Conditions => ({ p1: cleanPlayer(), p2: cleanPlayer(), p3: cleanPlayer(), p4: cleanPlayer() });

export const isCleanLink = (l: Link): boolean => !l.latencyMs && !l.jitterMs && !l.lossPct && !l.bandwidthKbps;

export function describeLink(l: Link): string {
  const parts: string[] = [];
  if (l.latencyMs || l.jitterMs) parts.push(`+${l.latencyMs}${l.jitterMs ? `±${l.jitterMs}` : ''} ms`);
  if (l.lossPct) parts.push(`${l.lossPct}% loss${l.burst > 1 ? ` in bursts of ${l.burst}` : ''}`);
  if (l.bandwidthKbps) parts.push(l.bandwidthKbps >= 1000 ? `${l.bandwidthKbps / 1000} Mbit/s` : `${l.bandwidthKbps} kbit/s`);
  return parts.join(', ');
}

const ARROW: Record<Direction | 'both', string> = { up: '↑', down: '↓', both: '↕' };

/** One line per thing that is wrong with a player's link; empty when clean. */
export function describePlayer(net: PlayerNet): string[] {
  const lines: string[] = [];
  if (net.cut) lines.push('DISCONNECTED (connection cut)');
  const { up, down } = net.stalled;
  if (up || down) lines.push(`STALLED ${ARROW[up && down ? 'both' : up ? 'up' : 'down']}`);
  const black = net.blackout;
  if (black.up || black.down) lines.push(`BLACKOUT ${ARROW[black.up && black.down ? 'both' : black.up ? 'up' : 'down']} (all packets lost)`);
  for (const layer of LAYERS) {
    const links = net[layer];
    const same = describeLink(links.up) === describeLink(links.down);
    if (same) {
      if (!isCleanLink(links.up)) lines.push(`${ARROW.both} ${describeLink(links.up)} [${layer}]`);
    } else {
      for (const dir of DIRECTIONS) if (!isCleanLink(links[dir])) lines.push(`${ARROW[dir]} ${describeLink(links[dir])} [${layer}]`);
    }
  }
  return lines;
}

/** The persistent summary: every impaired player, grouping players whose conditions are identical. */
export function summarize(conditions: Conditions): Array<{ who: string; lines: string[] }> {
  const groups = new Map<string, { players: PlayerKey[]; lines: string[] }>();
  for (const key of PLAYERS) {
    const lines = describePlayer(conditions[key]);
    if (!lines.length) continue;
    const id = lines.join('|');
    const group = groups.get(id) ?? { players: [], lines };
    group.players.push(key);
    groups.set(id, group);
  }
  return [...groups.values()].map((g) => ({
    who: g.players.length === PLAYERS.length ? 'ALL' : g.players.join(', ').toUpperCase(),
    lines: g.lines,
  }));
}

export const summaryText = (conditions: Conditions): string =>
  summarize(conditions).map((g) => `${g.who}: ${g.lines.join('; ')}`).join(' | ') || 'clean (loopback)';
