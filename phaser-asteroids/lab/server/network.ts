/** The impaired network: one proxy chain per player, and the conditions that drive them. */
import { seededRng } from '../../src/core/rng';
import { DIRECTIONS, LAYERS, PLAYERS, cleanConditions, cleanPlayer, type Conditions, type Direction, type Layer, type PlayerKey } from '../shared/conditions';
import type { Command } from '../shared/commands';
import { startMessageProxy, startStreamProxy, type MessageProxy, type StreamProxy } from './proxies';
import { Shaper, realClock, type Clock } from './shaper';

/** Presets are expanded into `net` commands before they get here. */
export type NetCommand = Extract<Command, { type: 'net' | 'stall' | 'drop' | 'clear' }>;

interface Chain {
  shapers: Record<Layer, Record<Direction, Shaper>>;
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
}

export class Network {
  conditions: Conditions = cleanConditions();
  private readonly chains = new Map<PlayerKey, Chain>();
  private readonly timers = new Map<string, unknown>();
  private readonly clock: Clock;
  private seed: number;

  private constructor(private readonly options: NetworkOptions) {
    this.clock = options.clock ?? realClock;
    this.seed = options.seed ?? 1;
  }

  static async start(options: NetworkOptions): Promise<Network> {
    const network = new Network(options);
    for (const [index, player] of PLAYERS.entries()) {
      const shapers = network.makeShapers(player, index);
      const message = await startMessageProxy(options.upstream, shapers.message);
      const stream = await startStreamProxy(options.basePort ? options.basePort + index : 0, message.port, shapers.stream);
      network.chains.set(player, { shapers, stream, message });
    }
    return network;
  }

  private makeShapers(player: PlayerKey, index: number): Chain['shapers'] {
    const make = (layer: Layer, dir: Direction, salt: number): Shaper => {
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
    return `ws://127.0.0.1:${this.chain(player).stream.port}/mp`;
  }

  apply(command: NetCommand): void {
    switch (command.type) {
      case 'net':
        for (const p of command.targets) for (const dir of command.dirs) Object.assign(this.conditions[p][command.layer][dir], command.patch);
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
          for (const key of [`stall:${p}:up`, `stall:${p}:down`, `cut:${p}`]) this.cancel(key);
          if (this.conditions[p].cut) this.chain(p).stream.restore();
          this.conditions[p] = cleanPlayer();
        }
        break;
    }
    this.changed(command.targets);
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
      if (chain) for (const layer of LAYERS) for (const dir of DIRECTIONS) chain.shapers[layer][dir].poke();
    }
    this.options.onChange?.();
  }

  /** Running totals: bytes on the TCP stream (WebSocket framing included, TCP/IP headers not), and messages lost. */
  counters(player: PlayerKey): { upBytes: number; downBytes: number; upDropped: number; downDropped: number; queuedDownBytes: number } {
    const { shapers } = this.chain(player);
    return {
      upBytes: shapers.stream.up.deliveredBytes,
      downBytes: shapers.stream.down.deliveredBytes,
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
