/** The impaired network: one proxy chain per player, and the conditions that drive them. */
import { seededRng } from '../../src/core/rng';
import { DIRECTIONS, PLAYERS, SHAPED_LAYERS, cleanConditions, cleanPlayer, type Conditions, type Direction, type PlayerKey, type ShapedLayer } from '../shared/conditions';
import type { Command } from '../shared/commands';
import { netemSettings, type PacketControl } from './packet';
import type { Socket } from 'node:net';
import type { PerMessageDeflateOptions } from 'ws';
import { startMessageProxy, startStreamProxy, type MessageProxy, type StreamProxy } from './proxies';
import { Shaper, realClock, type Clock } from './shaper';

/** Presets are expanded into `net` commands before they get here. */
export type NetCommand = Extract<Command, { type: 'net' | 'stall' | 'blackout' | 'drop' | 'clear' }>;

/** What a packet-layer command says when the lab is not running in the packet lab. */
export const NO_PACKET_LAYER = 'the packet layer needs the packet lab (npm run lab:packet, docs/multiplayer-packet-lab.md)';
/** What a message- or stream-layer command says when the players are connected straight to the server (`direct`). */
export const DIRECT_ONLY_PACKET = 'the players are connected straight to the server here (direct mode): only the packet layer, blackouts and drops (run with --proxied for the others)';

interface Chain {
  shapers: Record<ShapedLayer, Record<Direction, Shaper>>;
  stream: StreamProxy;
  message: MessageProxy;
}

export interface NetworkOptions {
  /** The real multiplayer server's WebSocket URL. */
  upstream: string;
  /** Player N listens on `basePort + N - 1`; 0 picks free ports (tests). */
  basePort?: number;
  seed?: number;
  clock?: Clock;
  onChange?: () => void;
  /** The players' ports listen here (default the loopback address), or each on its own address (the packet lab's links). */
  host?: string;
  hosts?: readonly string[];
  /** The address browsers use to reach those ports (default the loopback address). */
  publicHost?: string;
  /** Real packet-level impairment on each player's own link (the packet lab). */
  packet?: PacketControl;
  /**
   * Direct mode: each player's connections go straight to the game server's HTTP server (proxies.ts), with no relay in between, so
   * the only impairment is the packet layer's.
   */
  direct?: (socket: Socket) => void;
  /** The compression the message proxy offers the browser (the game server's own settings), or none. */
  deflate?: PerMessageDeflateOptions | false;
}

export class Network {
  conditions: Conditions = cleanConditions();
  private readonly chains = new Map<PlayerKey, Chain>();
  private readonly timers = new Map<string, unknown>();
  /** The netem settings last sent for each player and direction, so only changes go to the helper. */
  private readonly applied = new Map<string, string>();
  private readonly clock: Clock;
  private seed: number;
  /** Inside `transaction`: the players whose packet-layer settings changed, sent once it ends. */
  private holding = 0;
  private readonly unsynced = new Set<PlayerKey>();

  private constructor(private readonly options: NetworkOptions) {
    this.clock = options.clock ?? realClock;
    this.seed = options.seed ?? 1;
  }

  static async start(options: NetworkOptions): Promise<Network> {
    const network = new Network(options);
    for (const [index, player] of PLAYERS.entries()) {
      const shapers = network.makeShapers(player, index);
      const message = await startMessageProxy(options.upstream, shapers.message, options.deflate ?? false);
      const stream = await startStreamProxy(options.basePort ? options.basePort + index : 0, options.direct ?? message.port, shapers.stream, options.hosts?.[index] ?? options.host);
      network.chains.set(player, { shapers, stream, message });
    }
    return network;
  }

  /** Whether packet-layer commands can be carried out here. */
  get packetLayer(): boolean {
    return !!this.options.packet;
  }

  /** Whether the players are connected straight to the server (only the packet layer impairs them). */
  get direct(): boolean {
    return !!this.options.direct;
  }

  private makeShapers(player: PlayerKey, index: number): Chain['shapers'] {
    const make = (layer: ShapedLayer, dir: Direction, salt: number): Shaper => {
      // Each shaper draws from its own seeded stream, so loss and jitter repeat from run to run.
      let rng = seededRng(this.seed * 1000 + index * 10 + salt);
      let seeded = this.seed;
      return new Shaper(
        () => this.conditions[player][layer][dir],
        // A stall is a silent link: it holds the bytes, so the message layer behind it sees nothing either.
        () => layer === 'stream' && this.conditions[player].stalled[dir],
        () => {
          if (seeded !== this.seed) {
            seeded = this.seed;
            rng = seededRng(this.seed * 1000 + index * 10 + salt);
          }
          return rng();
        },
        this.clock,
      );
    };
    return { message: { up: make('message', 'up', 1), down: make('message', 'down', 2) }, stream: { up: make('stream', 'up', 3), down: make('stream', 'down', 4) } };
  }

  /** Restarts every random stream (a tour sets its own seed). */
  reseed(seed: number): void {
    this.seed = seed;
  }

  url(player: PlayerKey): string {
    return `ws://${this.options.publicHost ?? '127.0.0.1'}:${this.chain(player).stream.port}/mp`;
  }

  apply(command: NetCommand): void {
    if (((command.type === 'net' && command.layer === 'packet') || command.type === 'blackout') && !this.options.packet) throw new Error(NO_PACKET_LAYER);
    if (this.options.direct && ((command.type === 'net' && command.layer !== 'packet') || command.type === 'stall')) throw new Error(DIRECT_ONLY_PACKET);
    switch (command.type) {
      case 'net':
        for (const p of command.targets) for (const dir of command.dirs) Object.assign(this.conditions[p][command.layer][dir], command.patch);
        break;
      case 'blackout':
        for (const p of command.targets) {
          for (const dir of command.dirs) {
            this.conditions[p].blackout[dir] = true;
            this.later(`blackout:${p}:${dir}`, command.seconds, () => {
              this.conditions[p].blackout[dir] = false;
              this.syncPacket([p]);
              this.changed([p]);
            });
          }
        }
        break;
      case 'stall':
        for (const p of command.targets) {
          for (const dir of command.dirs) {
            this.conditions[p].stalled[dir] = true;
            this.later(`stall:${p}:${dir}`, command.seconds, () => {
              this.conditions[p].stalled[dir] = false;
              this.changed([p]);
            });
          }
        }
        break;
      case 'drop':
        for (const p of command.targets) {
          this.conditions[p].cut = true;
          this.chain(p).stream.cut();
          for (const dir of DIRECTIONS) this.chain(p).shapers.message[dir].clear();
          this.later(`cut:${p}`, command.seconds, () => {
            this.conditions[p].cut = false;
            this.chain(p).stream.restore();
            this.changed([p]);
          });
        }
        break;
      case 'clear':
        for (const p of command.targets) {
          for (const key of [`stall:${p}:up`, `stall:${p}:down`, `blackout:${p}:up`, `blackout:${p}:down`, `cut:${p}`]) this.cancel(key);
          if (this.conditions[p].cut) this.chain(p).stream.restore();
          this.conditions[p] = cleanPlayer();
        }
        break;
    }
    this.syncPacket(command.targets);
    this.changed(command.targets);
  }

  /**
   * Runs `fn` and sends the packet layer only the settings it ended with: a tour step's `clear all` followed by its own settings
   * changes netem once, in place, where sent one at a time the clean link in between would delete the qdisc and lose whatever it
   * held queued (a backlog the next step should inherit, or a recovery should drain).
   */
  transaction(fn: () => void): void {
    this.holding++;
    try {
      fn();
    } finally {
      this.holding--;
      if (this.holding === 0 && this.unsynced.size) {
        const players = [...this.unsynced];
        this.unsynced.clear();
        this.syncPacket(players);
      }
    }
  }

  /** Sends the packet layer's settings to the kernel where they changed. */
  private syncPacket(players: readonly PlayerKey[]): void {
    const packet = this.options.packet;
    if (!packet) return;
    if (this.holding > 0) {
      for (const p of players) this.unsynced.add(p);
      return;
    }
    for (const p of players) {
      for (const dir of DIRECTIONS) {
        const settings = netemSettings(this.conditions[p].packet[dir], this.conditions[p].blackout[dir]);
        const key = `${p}:${dir}`;
        if (this.applied.get(key) === settings.join(' ')) continue;
        this.applied.set(key, settings.join(' '));
        packet.impair(p, dir, settings);
      }
    }
  }

  private later(key: string, seconds: number, fn: () => void): void {
    this.cancel(key);
    this.timers.set(key, this.clock.setTimeout(fn, seconds * 1000));
  }

  private cancel(key: string): void {
    const t = this.timers.get(key);
    if (t !== undefined) this.clock.clearTimeout(t);
    this.timers.delete(key);
  }

  private changed(players: readonly PlayerKey[]): void {
    for (const p of players) {
      const chain = this.chains.get(p);
      if (chain) for (const layer of SHAPED_LAYERS) for (const dir of DIRECTIONS) chain.shapers[layer][dir].poke();
    }
    this.options.onChange?.();
  }

  /** Running totals: bytes on the TCP stream (WebSocket framing included, TCP/IP headers not), and messages lost. */
  counters(player: PlayerKey): { upBytes: number; downBytes: number; upDropped: number; downDropped: number; queuedDownBytes: number } {
    const { shapers, stream } = this.chain(player);
    const direct = this.options.direct ? stream.bytes() : null;
    return {
      upBytes: direct?.up ?? shapers.stream.up.deliveredBytes,
      downBytes: direct?.down ?? shapers.stream.down.deliveredBytes,
      upDropped: shapers.message.up.dropped,
      downDropped: shapers.message.down.dropped,
      queuedDownBytes: shapers.message.down.queuedBytes + shapers.stream.down.queuedBytes,
    };
  }

  async close(): Promise<void> {
    for (const key of [...this.timers.keys()]) this.cancel(key);
    for (const chain of this.chains.values()) {
      await chain.stream.close();
      await chain.message.close();
    }
  }

  private chain(player: PlayerKey): Chain {
    const chain = this.chains.get(player);
    if (!chain) throw new Error(`no chain for ${player}`);
    return chain;
  }
}
