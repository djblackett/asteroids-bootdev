import { createAsteroid, type Asteroid } from '../../src/core/asteroid';
import type { GameSim } from '../../src/core/game';
import type { PlayerInput, PlayerState } from '../../src/core/player';
import { NO_INPUT } from '../../src/core/player';
import { PROTOCOL_VERSION, encodeInput, type RoomMode, type ServerMessage, type SnapshotMessage } from '../../src/net/protocol';
import { GameServer, type ServerOptionsInput, type Session } from '../../src/net/server/gameServer';
import type { Room } from '../../src/net/server/room';

type Msg<T extends ServerMessage['t']> = Extract<ServerMessage, { t: T }>;

/** A client wired straight into a `GameServer` (no sockets): what it sends is received synchronously, what it gets is recorded. */
export class FakeClient {
  readonly received: ServerMessage[] = [];
  /** Raw frames, for byte-exact comparisons between clients. */
  readonly frames: string[] = [];
  closedWith: { code: number; reason: string } | null = null;
  readonly session: Session;
  seq = 0;

  constructor(
    readonly server: GameServer,
    remote = 'test',
  ) {
    const session = server.connect(
      {
        send: (text) => {
          this.frames.push(text);
          this.received.push(JSON.parse(text) as ServerMessage);
        },
        close: (code, reason) => {
          this.closedWith = { code, reason };
        },
      },
      remote,
    );
    if (!session) throw new Error('server refused the connection');
    this.session = session;
  }

  send(message: object | string): void {
    this.session.receive(typeof message === 'string' ? message : JSON.stringify(message));
  }

  hello(name: string, token?: string): Msg<'welcome'> {
    this.send({ t: 'hello', v: PROTOCOL_VERSION, name, ...(token ? { token } : {}) });
    const welcome = this.last('welcome');
    if (!welcome) throw new Error(`no welcome for ${name}: ${JSON.stringify(this.received.slice(-2))}`);
    return welcome;
  }

  /** Sends one tick of input with the next sequence number. */
  input(input: Partial<PlayerInput> = {}): number {
    const seq = this.seq++;
    this.send({ t: 'in', s: seq, c: [encodeInput({ ...NO_INPUT, ...input })] });
    return seq;
  }

  /** The connection drops without a goodbye (network loss, closed tab). */
  drop(): void {
    this.session.closed();
  }

  all<T extends ServerMessage['t']>(type: T): Array<Msg<T>> {
    return this.received.filter((m): m is Msg<T> => m.t === type);
  }

  last<T extends ServerMessage['t']>(type: T): Msg<T> | undefined {
    const all = this.all(type);
    return all[all.length - 1];
  }

  snaps(): SnapshotMessage[] {
    return this.all('snap');
  }

  lastSnap(): SnapshotMessage {
    const snap = this.last('snap');
    if (!snap) throw new Error('no snapshot yet');
    return snap;
  }

  errors(): string[] {
    return this.all('error').map((e) => e.code);
  }

  get id(): string {
    return this.session.id;
  }
}

/** A server with short countdowns so tests reach play quickly, and a fixed seed so every round is reproducible. */
export function makeServer(options: ServerOptionsInput = {}): GameServer {
  return new GameServer({
    seed: 7,
    ...options,
    timing: { countdownTicks: 3, resultsTicks: 30, disconnectGraceTicks: 120, ...options.timing },
  });
}

export function ticks(server: GameServer, n: number): void {
  for (let i = 0; i < n; i++) server.tick();
}

/** Runs ticks until `done` (at most `max`). */
export function tickUntil(server: GameServer, done: () => boolean, max = 600): void {
  for (let i = 0; i < max && !done(); i++) server.tick();
  if (!done()) throw new Error(`condition not reached in ${max} ticks`);
}

export interface Lobby {
  server: GameServer;
  clients: FakeClient[];
  room: Room;
  code: string;
}

/** `count` clients in one room (the first is the host), not started. */
export function lobby(count: number, mode: RoomMode = 'coop', server: GameServer = makeServer()): Lobby {
  const names = ['Ada', 'Bix', 'Cyd', 'Dot', 'Eve', 'Fay', 'Gus', 'Hal', 'Ivy'];
  const clients: FakeClient[] = [];
  const host = new FakeClient(server);
  host.hello(names[0] as string);
  host.send({ t: 'create', mode, public: true });
  const code = host.last('room')?.room.code;
  if (!code) throw new Error('room not created');
  clients.push(host);
  for (let i = 1; i < count; i++) {
    const c = new FakeClient(server);
    c.hello(names[i] as string);
    c.send({ t: 'join', code });
    clients.push(c);
  }
  const room = server.rooms.get(code);
  if (!room) throw new Error('room missing');
  return { server, clients, room, code };
}

/** `lobby` + the host starts + the countdown runs out: a round is on, every client has a ship. */
export function playing(count: number, mode: RoomMode = 'coop', server?: GameServer): Lobby & { sim: GameSim } {
  const l = lobby(count, mode, server);
  l.clients[0]?.send({ t: 'start' });
  tickUntil(l.server, () => l.room.phase === 'playing');
  return { ...l, sim: l.room.sim as GameSim };
}

/** Empties the field and stops new asteroids and UFOs, so a test controls exactly what is there. */
export function quiet(sim: GameSim): void {
  sim.asteroids.length = 0;
  sim.ufos.length = 0;
  sim.ufoShots.length = 0;
  sim.powerups.length = 0;
  sim.spawner.spawnTimer = -1e9;
  sim.ufoSpawner.enabled = false;
  sim.startCooldown = 0;
}

export function shipOf(l: { room: Room; sim: GameSim }, client: FakeClient): PlayerState {
  const member = l.room.members.find((m) => m.id === client.id);
  const ship = member?.ship;
  const player = ship !== null && ship !== undefined ? l.sim.playerByNumber(ship) : null;
  if (!player) throw new Error(`${client.id} has no ship`);
  return player;
}

export function rockAt(sim: GameSim, x: number, y: number, radius = 20): Asteroid {
  const rock = createAsteroid(x, y, radius, 'standard');
  sim.asteroids.push(rock);
  return rock;
}

/** Strips the per-member header of a snapshot frame, leaving the part every member should receive identically. */
export function worldPart(frame: string): string {
  const at = frame.indexOf('"over":');
  if (at < 0) throw new Error('not a snapshot frame');
  return frame.slice(at);
}
