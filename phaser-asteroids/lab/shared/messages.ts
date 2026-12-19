/**
 * The lab's own channel between its server and its pages. It is separate from the game's WebSocket and never impaired, so the
 * measurements and the server's truth arrive whatever is being done to the game traffic.
 */
import type { WorldSnapshot } from '../../src/net/snapshotCodec';
import type { PredictionStrategyName } from '../../src/net/client/prediction';
import type { InterpolationStrategyName } from '../../src/net/client/interpolation';
import type { InputPolicy, RoomMode } from '../../src/net/protocol';
import type { Conditions, PlayerKey } from './conditions';
import type { OverlayKind, View } from './commands';
import type { ClientSample } from './measure';

export const PLAYER_NAMES: Record<PlayerKey, string> = { p1: 'Alpha', p2: 'Bravo', p3: 'Charlie', p4: 'Delta' };

export type PageRole = 'viewer' | 'client' | 'server-view';

export interface Diagnostics {
  connected: boolean;
  fps: number;
  frameP95Ms: number;
  snapshotAgeMs: number;
  bufferMs: number;
  starvedPct: number;
  predictionErrorPx: number;
  reconcilePx: number;
  /** Visible jumps over the last few seconds, own ship and others. */
  jumps: number;
  rttMs: number | null;
  downKbps: number;
  upKbps: number;
  serverQueue: number;
  dropped: number;
}

export interface LabState {
  conditions: Conditions;
  view: View;
  overlays: Record<OverlayKind, boolean>;
  bots: Record<PlayerKey, boolean>;
  /** Each client's prediction strategy, and the server's late-command policy. */
  prediction: Record<PlayerKey, PredictionStrategyName>;
  inputPolicy: InputPolicy;
  /** The server's ship-versus-ship lag compensation (a `compensate` name). */
  compensation: string;
  /** How each client draws everything but its own ship. */
  interpolation: Record<PlayerKey, InterpolationStrategyName>;
  tour: { name: string; title: string; step: number; steps: number; stepTitle: string; secondsLeft: number } | null;
  tours: Array<{ name: string; title: string }>;
}

export interface Notice {
  title: string;
  lines: string[];
  kind: 'change' | 'step' | 'event';
}

export type ToPage =
  | { t: 'state'; state: LabState }
  | ({ t: 'notice' } & Notice)
  | { t: 'diag'; players: Record<PlayerKey, Diagnostics>; host: { serverHz: number; stallMs: number } }
  /** The server's room clock, so a page can tell how old a snapshot really is. */
  | { t: 'clock'; tick: number; at: number; roomCode: string | null; mode: RoomMode; phase: string }
  /**
   * Where things are on the server at `tick`, every tick while playing: `[playerNumber, x, y, lives * 2 + respawning]` and
   * `[asteroidId, x, y, radius]`. Measures what the clients draw, and the `authoritative` overlay.
   */
  | { t: 'truth'; tick: number; round: number; ships: Array<[number, number, number, number]>; ast: Array<[number, number, number, number]> }
  | { t: 'world'; round: number; tick: number; world: WorldSnapshot };

export type FromPage =
  | { t: 'hello'; role: PageRole; player?: PlayerKey; renderer?: string; browser?: string }
  | { t: 'cmd'; line: string }
  | { t: 'sample'; player: PlayerKey; sample: ClientSample }
  | { t: 'event'; player: PlayerKey; text: string };
