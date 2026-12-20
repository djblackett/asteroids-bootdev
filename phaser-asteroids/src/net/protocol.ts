/**
 * The online multiplayer wire protocol, shared by the browser client and the authoritative server. JSON text frames over one
 * WebSocket. Clients only ever send *intents* (who they are, which room, what their controls are doing); everything that happens
 * in the world is decided by the server's `GameSim` and sent back as snapshots. See docs/multiplayer.md.
 *
 * Nothing here may import Node or Phaser: the server core (src/net/server) and the client (src/net/client) both use it.
 */
import type { SimEvent } from '../core/game';
import { NO_INPUT, type PlayerInput, type PlayerState, type SteerRequest } from '../core/player';
import { FIXED_TICK_RATE } from '../replay/constants';

export const PROTOCOL_VERSION = 1;

/** The server simulates at the same fixed rate as verified single-player runs. */
export const SERVER_TICK_RATE = FIXED_TICK_RATE;
/** A snapshot goes out every this many ticks (30 per second). */
export const SNAPSHOT_EVERY_TICKS = 2;
/** Client input commands are sent in batches of this many ticks (one message every 33 ms at 60 Hz). */
export const INPUT_BATCH_TICKS = 2;
/**
 * The server's input queue. Beyond `SERVER_MAX_QUEUED_INPUTS` waiting commands (100 ms: a fast clock, or a burst after a stall)
 * it keeps only the newest `SERVER_QUEUE_TRIM_TO`: the rest are discarded unplayed, and `ack` moves past them.
 */
export const SERVER_MAX_QUEUED_INPUTS = 6;
export const SERVER_QUEUE_TRIM_TO = 2;
/**
 * A ship whose queue is empty repeats its last command for this many ticks, then gets no input at all. The snapshot's `idle`
 * says how many ticks that has been going on, so a client can predict what the server is doing without it.
 */
export const SERVER_INPUT_STARVE_TICKS = 15;

/**
 * What the server does when a client's commands arrive late (see docs/multiplayer-prediction.md).
 *
 * - `trim`: a starved ship repeats its last command (then none, from `SERVER_INPUT_STARVE_TICKS`); a queue that grows past
 *   `SERVER_MAX_QUEUED_INPUTS` keeps only the newest `SERVER_QUEUE_TRIM_TO`. Late commands are often discarded.
 * - `catchup`: a starved ship gets no command (it waits), and the ticks it missed are owed: while it is owed some and has commands
 *   waiting, it takes two in one tick. At most `CATCHUP_MAX_DEBT` ticks are owed; a backlog deeper than that is stale and trimmed
 *   as above. The ship follows exactly the commands the client sent, a little late; it can never move more than they say.
 */
export type InputPolicy = 'trim' | 'catchup';
export const INPUT_POLICIES: readonly InputPolicy[] = ['trim', 'catchup'];
export const DEFAULT_INPUT_POLICY: InputPolicy = 'catchup';
export const CATCHUP_MAX_DEBT = 24;
/**
 * `catchup` takes a second command only while more than this many would still be waiting: the queue's normal cushion is left
 * alone, so a link that is merely uneven does not have it drained into the next starved tick.
 */
export const CATCHUP_CUSHION = 2;

/** The deepest queue the server keeps for a member owed `debt` ticks; beyond it the queue is trimmed. */
export function inputQueueLimit(policy: InputPolicy, debt: number): number {
  return policy === 'catchup' ? SERVER_MAX_QUEUED_INPUTS + Math.min(debt, CATCHUP_MAX_DEBT) : SERVER_MAX_QUEUED_INPUTS;
}

/** Ticks a ship can go without a command before the ones it missed will be thrown away when they arrive. */
export function inputExpiryTicks(policy: InputPolicy): number {
  return policy === 'catchup' ? CATCHUP_MAX_DEBT : SERVER_MAX_QUEUED_INPUTS;
}

/** The command a starved ship gets on its `n`th tick without one (counting from 1), given the last one it had. */
export function idleCommand(policy: InputPolicy, n: number, last: PlayerInput): PlayerInput {
  return policy === 'trim' && n <= SERVER_INPUT_STARVE_TICKS ? last : NO_INPUT;
}
/** At most this many input commands in one `in` message (a client catching up after a stall). */
export const MAX_COMMANDS_PER_MESSAGE = 8;
/** Larger frames are refused by the transport before any parsing. */
export const MAX_MESSAGE_BYTES = 4096;
export const MAX_PLAYERS_PER_ROOM = 8;
export const ROOM_CODE_LENGTH = 4;
/** No I, O, 0 or 1: codes are read aloud and typed on phones. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

export type RoomMode = 'coop' | 'versus';
export const ROOM_MODES: readonly RoomMode[] = ['coop', 'versus'];

/**
 * lobby: waiting for the host to start. countdown: a round is about to begin. playing: the round is on.
 * results: the round is over; the next one counts down by itself.
 */
export type RoomPhase = 'lobby' | 'countdown' | 'playing' | 'results';

/** Button bits of an input command. */
export const BUTTON_SHOOT = 1;
export const BUTTON_LASER = 2;
export const BUTTON_BOOST = 4;
const BUTTON_MASK = BUTTON_SHOOT | BUTTON_LASER | BUTTON_BOOST;

/**
 * One tick of one player's controls: `[rotate, move, buttons]`, plus `[heading, steerMode]` for a touch stick request
 * (steerMode 1 = point, 2 = assist). Compact because a client sends 60 of these a second.
 */
export type InputTuple = [number, number, number] | [number, number, number, number, number];

// --- client -> server --------------------------------------------------------------------------------------------------------

export type ClientMessage =
  /**
   * First message on every connection. `token` resumes the seat of a dropped connection. `k` names the client instance and `n`
   * counts its connection attempts, so that an attempt which arrives late cannot take the seat back from a newer one.
   */
  | { t: 'hello'; v: number; name: string; token?: string; k?: string; n?: number }
  | { t: 'list' }
  | { t: 'create'; mode: RoomMode; public: boolean }
  | { t: 'join'; code: string }
  | { t: 'leave' }
  /** Host only: start the first round from the lobby (later rounds start by themselves). */
  | { t: 'start' }
  /** Host only, in the lobby: co-op or versus. */
  | { t: 'mode'; mode: RoomMode }
  /**
   * Host only, private co-op rooms on a server that allows bots (docs/multiplayer-bots.md): seat an AI teammate. `profile` names a
   * simulated network condition for it, and is honoured only by a development server that offers profiles.
   */
  | { t: 'addbot'; profile?: string }
  /** Host only: send a bot away (`id` is its member id). */
  | { t: 'rmbot'; id: string }
  /**
   * `s` is the sequence number of the first command; the rest follow consecutively. `a`, only to a server whose welcome said
   * `acks`: the tick of the newest snapshot this client has received (docs/multiplayer-congestion.md). `v`: the render tick the
   * screen showed (to 0.1 tick) when the first command was sampled, for lag compensation (docs/multiplayer-combat.md).
   */
  | { t: 'in'; s: number; c: InputTuple[]; a?: number; v?: number }
  /** The newest snapshot's tick, from a client that is not sending inputs (dead, watching, controls held): `a` without commands. */
  | { t: 'ack'; a: number }
  | { t: 'ping'; c: number };

// --- server -> client --------------------------------------------------------------------------------------------------------

export type ErrorCode =
  | 'bad_message'
  | 'bad_version'
  | 'bad_name'
  | 'not_in_room'
  | 'already_in_room'
  | 'room_not_found'
  | 'room_full'
  | 'not_host'
  | 'wrong_phase'
  | 'rate_limited'
  | 'server_full'
  | 'resume_failed'
  | 'mode_disabled'
  | 'bots_disabled'
  | 'bots_refused'
  | 'server_error';

export interface MemberInfo {
  /** Public, stable for the life of the seat (also across a resumed connection). Never the secret resume token. */
  id: string;
  name: string;
  /** Index into the online colour palette; unique within the room. */
  color: number;
  /** This member's ship in the current round (its `playerNumber`), or null while spectating / in the lobby. */
  ship: number | null;
  connected: boolean;
  host: boolean;
  /** Rounds won (versus: last ship standing; co-op: best score of the round). */
  wins: number;
  /** An AI teammate seated by the host (set by the server; a player's name can never make it true). Absent for people. */
  bot?: boolean;
  /** A bot's simulated network condition (development servers only). */
  profile?: string;
}

export interface RoundResult {
  round: number;
  reason: string;
  /** Best first. */
  standings: Array<{ id: string; name: string; color: number; score: number; survived: boolean; bot?: boolean }>;
  winnerId: string | null;
}

export interface RoomInfo {
  code: string;
  mode: RoomMode;
  phase: RoomPhase;
  public: boolean;
  round: number;
  /** Ticks left in the countdown / results phase (0 otherwise). */
  phaseTicks: number;
  members: MemberInfo[];
  maxPlayers: number;
  lastResult: RoundResult | null;
  /** How the room treats late commands. Absent from older servers, which `trim`. */
  inputPolicy?: InputPolicy;
}

export interface RoomSummary {
  code: string;
  mode: RoomMode;
  phase: RoomPhase;
  players: number;
  maxPlayers: number;
  host: string;
}

export type ServerMessage =
  /**
   * `acks`: this server paces snapshots by the client's acknowledgements (`a` on `in`, and `ack`); a client sends them only
   * then. Absent from older servers. `snapshotEvery` is the fastest rate: under congestion snapshots come less often.
   */
  | {
      t: 'welcome';
      v: number;
      id: string;
      token: string;
      name: string;
      tickRate: number;
      snapshotEvery: number;
      resumed: boolean;
      acks?: boolean;
      /** The room modes this server offers (absent from older servers, which offer both). Versus is a feature flag, off in production. */
      modes?: RoomMode[];
      /** Present when this server lets hosts of private co-op rooms add bots: at most `max` to a room; `profiles`: simulated links (development only). */
      bots?: { max: number; profiles?: string[] };
    }
  | { t: 'rooms'; rooms: RoomSummary[] }
  | { t: 'room'; room: RoomInfo; you: string }
  /** `closed`: the server shut the room down (a fault in it); the error that explains comes just before. */
  | { t: 'left'; reason: 'left' | 'removed' | 'closed' }
  | { t: 'error'; code: ErrorCode; msg: string }
  | { t: 'pong'; c: number; tick: number }
  | SnapshotMessage;

// --- snapshots --------------------------------------------------------------------------------------------------------------

/** Ship flag bits (other players' ships carry only these, not their full state). */
export const SHIP_RESPAWNING = 1;
export const SHIP_MEGA = 2;
export const SHIP_BOOST = 4;
export const SHIP_RAPID = 8;
export const SHIP_MULTI = 16;
export const SHIP_SHIELD = 32;
export const SHIP_LIGHTNING = 64;

/** `[playerNumber, color, x, y, rotation, lives, score, flags, boostTimer]` */
export type ShipTuple = [number, number, number, number, number, number, number, number, number];
/** `[id, x, y, radius, archetype (0 standard, 1 armored, 2 volatile), hitPoints, maxHitPoints, dying (0/1), deathTimer, hitFlashTimer]` */
export type AsteroidTuple = [number, number, number, number, number, number, number, number, number, number];
/** `[id, x, y, vx, vy, owner, charged (0/1)]` */
export type ShotTuple = [number, number, number, number, number, number, number];
/** `[id, x, y, type (0 large, 1 small), blink (0/1)]` */
export type UfoTuple = [number, number, number, number, number];
/** `[id, x, y, vx, vy]` */
export type UfoShotTuple = [number, number, number, number, number];
/** `[id, x, y, type index (see POWERUP_TYPES), lifetime]` */
export type PowerUpTuple = [number, number, number, number, number];
/** `[owner, startX, startY, endX, endY, timer, lifetime]` */
export type LaserTuple = [number, number, number, number, number, number, number];
/** `[x, y, type index, age]` */
export type PickupFlashTuple = [number, number, number, number];
/** `[x, y, radius, depth, age]` */
export type VolatileFlashTuple = [number, number, number, number, number];
/** `[age, x0, y0, x1, y1, ...]` */
export type LightningFlashTuple = number[];

export interface SnapshotMessage {
  t: 'snap';
  /** Server tick this state belongs to (after that tick was simulated). */
  tick: number;
  round: number;
  /** Highest input sequence number of yours the server has applied or discarded (-1: none yet this round). */
  ack: number;
  /**
   * Ticks your ship has been simulated since the server last had a command of yours to apply: 0 while your input keeps up.
   * Those ticks repeated the last command, and from `SERVER_INPUT_STARVE_TICKS` on used none. Absent from older servers.
   */
  idle?: number;
  /** Your ship's full state for prediction and the HUD; null while you have no ship. */
  me: PlayerState | null;
  over: boolean;
  time: number;
  ships: ShipTuple[];
  ast: AsteroidTuple[];
  shots: ShotTuple[];
  ufos: UfoTuple[];
  ushots: UfoShotTuple[];
  pups: PowerUpTuple[];
  lasers: LaserTuple[];
  pfx: PickupFlashTuple[];
  vfx: VolatileFlashTuple[];
  lfx: LightningFlashTuple[];
  shake: number;
  /** Seconds of Slow Motion left (0: off). */
  slow: number;
  /** `[kills, banner kills, banner name, banner colour, banner timer, banner duration]`, banner fields absent without a banner. */
  combo: [number] | [number, number, string, number, number, number];
  /** Everything the simulation reported since the previous snapshot, in order (sounds, kill feed). */
  ev: SimEvent[];
}

// --- validation -------------------------------------------------------------------------------------------------------------

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** The largest jump forward a client's input sequence may make in one message (10 s of ticks): anything else is not a real client. */
export const MAX_SEQ_JUMP = 600;
export const MAX_SEQ = 2 ** 31 - 1;
const isTick = (v: unknown): v is number => isInt(v) && v >= 0 && v <= MAX_SEQ;

/** Clamps a finite number into [lo, hi]; anything else is a protocol violation (returns null). */
function finiteIn(v: unknown, lo: number, hi: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.min(hi, Math.max(lo, v));
}

/**
 * Turns one wire command into the simulation's input. Values outside their ranges are clamped (a gamepad stick reporting 1.0001
 * is not an attack); anything that is not a finite number, or unknown button bits, makes the whole message invalid.
 */
export function decodeInput(tuple: unknown): PlayerInput | null {
  if (!Array.isArray(tuple) || (tuple.length !== 3 && tuple.length !== 5)) return null;
  const rotate = finiteIn(tuple[0], -1, 1);
  const move = finiteIn(tuple[1], -1, 1);
  const buttons = tuple[2];
  if (rotate === null || move === null || !isInt(buttons) || buttons < 0 || (buttons & ~BUTTON_MASK) !== 0) return null;
  let steer: SteerRequest | undefined;
  if (tuple.length === 5) {
    const heading = finiteIn(tuple[3], -1e6, 1e6);
    const mode = tuple[4];
    if (heading === null || (mode !== 1 && mode !== 2)) return null;
    steer = { heading: ((heading % 360) + 360) % 360, mode: mode === 1 ? 'point' : 'assist' };
  }
  return {
    rotate,
    move,
    shoot: (buttons & BUTTON_SHOOT) !== 0,
    laser: (buttons & BUTTON_LASER) !== 0,
    boost: (buttons & BUTTON_BOOST) !== 0,
    ...(steer ? { steer } : {}),
  };
}

/** The client side of `decodeInput`: rounds to what the wire needs. */
export function encodeInput(input: PlayerInput): InputTuple {
  const r = (v: number): number => (Number.isFinite(v) ? Math.round(Math.min(1, Math.max(-1, v)) * 1000) / 1000 : 0);
  const buttons = (input.shoot ? BUTTON_SHOOT : 0) | (input.laser ? BUTTON_LASER : 0) | (input.boost ? BUTTON_BOOST : 0);
  if (input.steer) {
    return [r(input.rotate), r(input.move), buttons, Math.round(input.steer.heading * 100) / 100, input.steer.mode === 'point' ? 1 : 2];
  }
  return [r(input.rotate), r(input.move), buttons];
}

export function isRoomCode(v: unknown): v is string {
  if (typeof v !== 'string' || v.length !== ROOM_CODE_LENGTH) return false;
  for (const ch of v) if (!ROOM_CODE_ALPHABET.includes(ch)) return false;
  return true;
}

/** Normalises what a person typed into a room code (case, spaces); null if it cannot be one. */
export function normalizeRoomCode(raw: string): string | null {
  const code = raw.replace(/\s+/g, '').toUpperCase();
  return isRoomCode(code) ? code : null;
}

/**
 * Parses one text frame from a client. Only the fields listed in `ClientMessage` are read, and every one is type- and
 * range-checked; anything else is ignored. A frame that fails here is never acted upon.
 */
export function parseClientMessage(text: string): Parsed<ClientMessage> {
  if (text.length > MAX_MESSAGE_BYTES) return fail('message too large');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('not JSON');
  }
  if (!isRecord(raw) || typeof raw.t !== 'string') return fail('not a message');
  switch (raw.t) {
    case 'hello': {
      if (!isInt(raw.v)) return fail('hello: version');
      if (typeof raw.name !== 'string' || raw.name.length > 256) return fail('hello: name');
      if (raw.token !== undefined && (typeof raw.token !== 'string' || !/^[0-9a-f]{32}$/.test(raw.token))) return fail('hello: token');
      if (raw.k !== undefined && (typeof raw.k !== 'string' || !/^[0-9a-f]{16}$/.test(raw.k))) return fail('hello: instance');
      if (raw.n !== undefined && (!isInt(raw.n) || raw.n < 1)) return fail('hello: attempt');
      const attempt = raw.k !== undefined && raw.n !== undefined ? { k: raw.k as string, n: raw.n } : {};
      return { ok: true, value: { t: 'hello', v: raw.v, name: raw.name, ...(raw.token ? { token: raw.token } : {}), ...attempt } };
    }
    case 'list':
    case 'leave':
    case 'start':
      return { ok: true, value: { t: raw.t } };
    case 'create': {
      if (!ROOM_MODES.includes(raw.mode as RoomMode)) return fail('create: mode');
      if (typeof raw.public !== 'boolean') return fail('create: public');
      return { ok: true, value: { t: 'create', mode: raw.mode as RoomMode, public: raw.public } };
    }
    case 'mode': {
      if (!ROOM_MODES.includes(raw.mode as RoomMode)) return fail('mode: mode');
      return { ok: true, value: { t: 'mode', mode: raw.mode as RoomMode } };
    }
    case 'addbot': {
      if (raw.profile !== undefined && (typeof raw.profile !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(raw.profile))) return fail('addbot: profile');
      return { ok: true, value: { t: 'addbot', ...(raw.profile !== undefined ? { profile: raw.profile as string } : {}) } };
    }
    case 'rmbot': {
      if (typeof raw.id !== 'string' || !/^[0-9a-f]{12}$/.test(raw.id)) return fail('rmbot: id');
      return { ok: true, value: { t: 'rmbot', id: raw.id } };
    }
    case 'join': {
      if (!isRoomCode(raw.code)) return fail('join: code');
      return { ok: true, value: { t: 'join', code: raw.code } };
    }
    case 'in': {
      if (!isInt(raw.s) || raw.s < 0 || raw.s > MAX_SEQ) return fail('in: sequence');
      if (!Array.isArray(raw.c) || raw.c.length === 0 || raw.c.length > MAX_COMMANDS_PER_MESSAGE) return fail('in: commands');
      // Validated here, decoded again by the room: a message with one bad command is refused whole.
      for (const command of raw.c) if (decodeInput(command) === null) return fail('in: command');
      if (raw.a !== undefined && !isTick(raw.a)) return fail('in: ack');
      if (raw.v !== undefined && (typeof raw.v !== 'number' || !Number.isFinite(raw.v) || raw.v < 0 || raw.v > MAX_SEQ)) return fail('in: view');
      return {
        ok: true,
        value: { t: 'in', s: raw.s, c: raw.c as InputTuple[], ...(raw.a !== undefined ? { a: raw.a as number } : {}), ...(raw.v !== undefined ? { v: raw.v as number } : {}) },
      };
    }
    case 'ack': {
      if (!isTick(raw.a)) return fail('ack: tick');
      return { ok: true, value: { t: 'ack', a: raw.a } };
    }
    case 'ping': {
      if (typeof raw.c !== 'number' || !Number.isFinite(raw.c)) return fail('ping: clock');
      return { ok: true, value: { t: 'ping', c: raw.c } };
    }
    default:
      return fail(`unknown message type`);
  }
}
