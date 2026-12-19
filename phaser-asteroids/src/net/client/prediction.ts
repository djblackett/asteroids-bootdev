import { NO_INPUT, updatePlayer, type PlayerInput, type PlayerState, type PlayerUpdateResult } from '../../core/player';
import { FIXED_DT } from '../../replay/constants';
import { idleCommand, inputQueueLimit, type InputPolicy } from '../protocol';

/**
 * How the local ship is predicted, corrected and drawn. `legacy` is the original algorithm, kept for comparison in the network lab;
 * `bounded` is the default. The other two switch on one part of `bounded` each, so the lab can say which part does what.
 * See docs/multiplayer-prediction.md for the measurements behind the numbers.
 */
export interface PredictionStrategy {
  /**
   * Believe the server's `idle`: inputs it has gone without for longer than its queue can absorb are treated as discarded, and
   * while that lasts the ship is shown doing what the server is doing with it, not what the controls ask.
   */
  expiry: boolean;
  /**
   * With no snapshot for this long (ms, at least; it adapts to the link's usual gaps) the controls are held, and the ship is
   * predicted with no command, so the client and the server stay in step whichever direction failed. 0: never.
   */
  blindAfterMs: number;
  /**
   * While held for lack of snapshots: `nothing` sends no commands (the server's ship waits, as predicted, and the backlog stays
   * small enough to be caught up rather than discarded); `neutral` sends neutral ones.
   */
  blindSends: 'nothing' | 'neutral';
  /**
   * `legacy`: a correction under 60 px fades exponentially (12/s), a larger one is drawn at once; rotation is never smoothed.
   * `capped`: a correction fades at no more than 480 px/s (a quarter second for the largest one blended), up to 120 px and 90°;
   * anything larger, a respawn, or a hit is drawn at once. Smoothing only moves what is drawn, never the simulation.
   */
  smoothing: 'legacy' | 'capped';
  /**
   * Unacknowledged ticks predicted. `legacy`: older ones are thrown away (a sliding window). Otherwise a safety net behind
   * `expiry`: past this many, whatever the server says, the ship is shown doing what the server is doing with it (as `starved`).
   */
  horizonTicks: number;
}

export const PREDICTION_STRATEGIES = {
  legacy: { expiry: false, blindAfterMs: 0, blindSends: 'neutral', smoothing: 'legacy', horizonTicks: 120 },
  bounded: { expiry: true, blindAfterMs: 300, blindSends: 'nothing', smoothing: 'capped', horizonTicks: 180 },
  /** `bounded`, but sending neutral commands while blind. */
  neutral: { expiry: true, blindAfterMs: 300, blindSends: 'neutral', smoothing: 'capped', horizonTicks: 180 },
  /** `bounded` without holding the controls when snapshots stop. */
  expiry: { expiry: true, blindAfterMs: 0, blindSends: 'nothing', smoothing: 'capped', horizonTicks: 180 },
  /** `legacy` prediction with `bounded`'s smoothing: what smoothing alone does. */
  smoothed: { expiry: false, blindAfterMs: 0, blindSends: 'neutral', smoothing: 'capped', horizonTicks: 120 },
} as const satisfies Record<string, PredictionStrategy>;

export type PredictionStrategyName = keyof typeof PREDICTION_STRATEGIES;
export const PREDICTION_STRATEGY_NAMES = Object.keys(PREDICTION_STRATEGIES) as PredictionStrategyName[];
export const DEFAULT_PREDICTION: PredictionStrategyName = 'bounded';

export const isPredictionStrategy = (name: string): name is PredictionStrategyName => name in PREDICTION_STRATEGIES;

/**
 * - `live`: the controls drive the ship at once (normal play).
 * - `starved`: snapshots arrive but the server has gone without this client's input for longer than it will make up (an upload
 *   stall), or acknowledgements are beyond the horizon. The ship is shown doing what the server is doing with it; the controls
 *   still go out, so the newest of them act the moment the link recovers.
 * - `blind`: no snapshots (download or both directions). The ship is predicted with no command, and nothing (or a neutral
 *   command) is sent, so the server's ship does the same.
 */
export type PredictionMode = 'live' | 'starved' | 'blind';

/** What one reconciliation did, for diagnostics. */
export interface Correction {
  /** How far the simulated ship moved when the snapshot was applied (px). */
  px: number;
  /** Of that, how much was drawn at once instead of blended (px). */
  shownPx: number;
  /** The server respawned or hit the ship: a change meant to be seen, not an error. */
  event: boolean;
}

/** Legacy smoothing: corrections below this are blended (exponentially, at `LEGACY_RATE` per second). */
const LEGACY_SNAP_PX = 60;
const LEGACY_RATE = 12;
/** Capped smoothing: the largest correction blended, and how fast blending may move the drawn ship on top of its own motion. */
const SNAP_PX = 120;
const SNAP_DEG = 90;
const BLEND_RATE = 15;
const BLEND_MAX_PX_PER_S = 480;
const BLEND_MIN_PX_PER_S = 30;
const BLEND_MAX_DEG_PER_S = 720;
const BLEND_MIN_DEG_PER_S = 60;
/** Blindness threshold: this multiple of the link's recent 90th-percentile snapshot gap, within [blindAfterMs, BLIND_MAX_MS]. */
const BLIND_GAP_FACTOR = 1.5;
const BLIND_MAX_MS = 600;
const GAP_HISTORY = 90;
/** A bound on memory for a client that is never acknowledged; far beyond any horizon. */
const MAX_PENDING = 1200;

const clonePlayer = (p: PlayerState): PlayerState => structuredClone(p);

/** Degrees from `b` to `a` the short way round, in (-180, 180]. */
const angleDiff = (a: number, b: number): number => {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? d - 360 : d;
};

/**
 * Client-side prediction of the local ship. Every input this client sends is applied here at once with the very same
 * `updatePlayer` the server runs, so the ship answers the controls with no network delay. Each snapshot carries the server's state
 * of the ship after the last input it took (`ack`) and how many ticks it has run since without one (`idle`); the prediction
 * restarts from that and replays the inputs still in flight. Movement is deterministic, so the replay lands where the prediction
 * already was unless something only the server knows about happened (a hit, a respawn, a bounce, or inputs it never got).
 *
 * The simulated ship (`state`) and what is drawn are separate: a correction changes `state` at once, and only the drawn position
 * blends towards it (`errorX`/`errorY`/`errorRotation`).
 */
export class Predictor {
  private pending: Array<{ seq: number; input: PlayerInput }> = [];
  private strategy: PredictionStrategy = PREDICTION_STRATEGIES[DEFAULT_PREDICTION];
  strategyName: PredictionStrategyName = DEFAULT_PREDICTION;
  /** The predicted ship (null while this client has no ship). */
  state: PlayerState | null = null;
  /** Visual-only offset still being blended away after a correction. */
  errorX = 0;
  errorY = 0;
  errorRotation = 0;
  /** Corrections larger than a rounding error, for diagnostics and tests. */
  corrections = 0;
  /** Corrections drawn at once instead of blended (events excluded). */
  snaps = 0;
  /** The most recent reconciliation. */
  lastCorrection: Correction | null = null;
  mode: PredictionMode = 'live';
  /** When the controls were last not live (ms, the caller's clock), or null. */
  heldAt: number | null = null;

  /** How the server treats late commands (from the room): when they expire, and what a starved ship gets meanwhile. */
  inputPolicy: InputPolicy = 'trim';
  /** The command the server took at `ack`: what it repeats while starved. */
  private ackInput: PlayerInput = NO_INPUT;
  /** The latest snapshot said the server is starved of this client's input. */
  private starvedBySnapshot = false;
  /** While starved: the server idle tick the predicted state has reached. */
  private idleTick = 0;
  /** While starved: ticks the prediction is ahead of the snapshot (its lead). */
  private starvedLead = 0;
  private lastSnapshotAt: number | null = null;
  private readonly gaps: number[] = [];
  /** Nothing is being sent (held while blind). */
  private silent = false;
  /** The first input sent after the latest silent stretch: the server's idle ticks since then are of this client's own making. */
  private resumeSeq: number | null = null;

  setStrategy(name: PredictionStrategyName): void {
    this.strategyName = name;
    this.strategy = PREDICTION_STRATEGIES[name];
    this.errorX = 0;
    this.errorY = 0;
    this.errorRotation = 0;
    if (!this.strategy.expiry) this.starvedBySnapshot = false;
    if (this.strategy.blindAfterMs === 0 && this.mode === 'blind') this.mode = 'live';
  }

  reset(): void {
    this.pending = [];
    this.state = null;
    this.errorX = 0;
    this.errorY = 0;
    this.errorRotation = 0;
    this.mode = 'live';
    this.starvedBySnapshot = false;
    this.lastSnapshotAt = null;
    this.gaps.length = 0;
    this.ackInput = NO_INPUT;
    this.silent = false;
    this.resumeSeq = null;
  }

  get unacknowledged(): number {
    return this.pending.length;
  }

  /** How many ticks the predicted ship is ahead of the newest snapshot: how far to project the local ship's own shots. */
  get leadTicks(): number {
    return this.mode === 'starved' ? this.starvedLead : this.pending.length;
  }

  /** The snapshot gap after which this link counts as silent (ms), or null when blindness is not detected. */
  get blindThresholdMs(): number | null {
    const base = this.strategy.blindAfterMs;
    if (base <= 0) return null;
    if (this.gaps.length < 10) return base;
    const sorted = [...this.gaps].sort((a, b) => a - b);
    const p90 = sorted[Math.floor(sorted.length * 0.9)] as number;
    return Math.min(BLIND_MAX_MS, Math.max(base, p90 * BLIND_GAP_FACTOR));
  }

  /** Once per local tick, before `outgoing` and `applyLocal`: decides whether the controls are live. */
  beginTick(nowMs: number): void {
    const s = this.strategy;
    if (!s.expiry && s.blindAfterMs <= 0) {
      this.mode = 'live';
      return;
    }
    const threshold = this.blindThresholdMs;
    const silent = threshold !== null && this.lastSnapshotAt !== null && nowMs - this.lastSnapshotAt > threshold;
    if (silent) this.mode = 'blind';
    else if (this.starvedBySnapshot) this.mode = 'starved';
    else this.mode = 'live';
    if (this.mode !== 'live') this.heldAt = nowMs;
  }

  /** The command to send for this tick, given what the controls say: neutral while blind, or null to send nothing at all. */
  outgoing(input: PlayerInput): PlayerInput | null {
    if (this.mode !== 'blind') return input;
    return this.strategy.blindSends === 'nothing' ? null : NO_INPUT;
  }

  /**
   * One local tick of input, just sent to the server as `seq` (exactly as sent: pass `outgoing`'s result), or not sent at all
   * (`seq` null: the ship waits, as the server's does without commands). Returns what the ship did (shots, laser, boost) for local
   * effects; null while starved, when the server will not act on it.
   */
  applyLocal(seq: number | null, input: PlayerInput): PlayerUpdateResult | null {
    if (!this.state) return null;
    if (seq === null) {
      this.silent = true;
      updatePlayer(this.state, NO_INPUT, FIXED_DT, true, this.idleIsCommand);
      return null;
    }
    if (this.silent) this.resumeSeq = seq;
    this.silent = false;
    this.pending.push({ seq, input });
    const limit = this.strategy.expiry ? MAX_PENDING : this.strategy.horizonTicks;
    if (this.pending.length > limit) this.pending.splice(0, this.pending.length - limit);
    // Starved (or gone silent while starved): the server is running the ship without us, and will throw these inputs away.
    if (this.mode === 'starved' || (this.mode === 'blind' && this.starvedBySnapshot)) {
      updatePlayer(this.state, this.idleInput(++this.idleTick), FIXED_DT, true, this.idleIsCommand);
      return null;
    }
    return updatePlayer(this.state, input, FIXED_DT);
  }

  /** Whether the server counts a tick without a command as one of the ship's commands (`trim` stands one in; `catchup` waits). */
  private get idleIsCommand(): boolean {
    return this.inputPolicy !== 'catchup';
  }

  /** What the server feeds a ship on its `n`th tick without a command. */
  private idleInput(n: number): PlayerInput {
    return idleCommand(this.inputPolicy, n, this.ackInput);
  }

  /** A snapshot arrived: the server's ship after input `ack`, and `idle` ticks since without one. */
  reconcile(server: PlayerState | null, ack: number, idle = 0, nowMs: number | null = null): void {
    if (nowMs !== null) {
      if (this.lastSnapshotAt !== null) {
        this.gaps.push(nowMs - this.lastSnapshotAt);
        if (this.gaps.length > GAP_HISTORY) this.gaps.shift();
      }
      this.lastSnapshotAt = nowMs;
    }
    if (!server) {
      this.reset();
      return;
    }
    const acked = this.pending.find((p) => p.seq === ack);
    if (acked) this.ackInput = acked.input;
    this.pending = this.pending.filter((p) => p.seq > ack);
    // Once the server has taken a command sent after the silence, its idle ticks are no longer of the silence's making.
    if (this.resumeSeq !== null && ack >= this.resumeSeq) this.resumeSeq = null;

    const next = clonePlayer(server);
    // The inputs held up on the way: as many as the server has gone ticks without one, of those sent before any silence of ours
    // (the server's idle ticks after that are explained by the silence). They arrive together, and if they are more than the
    // server's queue will keep, the server trims them, exactly as `Room.receiveInput` does.
    const resume = this.resumeSeq;
    const beforeSilence = resume === null ? this.pending.length : this.pending.filter((p) => p.seq < resume).length;
    const heldUp = Math.min(idle, beforeSilence);
    const beyondHorizon = this.pending.length > this.strategy.horizonTicks;
    this.starvedBySnapshot = this.strategy.expiry && (heldUp > inputQueueLimit(this.inputPolicy, idle) || beyondHorizon);
    if (this.starvedBySnapshot) {
      // The inputs the server went without are gone (its queue trims them when they turn up); the rest are not due yet. Show the
      // ship as the server will have it after that many more ticks without us.
      this.starvedLead = Math.max(0, this.pending.length - idle);
      this.idleTick = idle;
      for (let i = 0; i < this.starvedLead; i++) updatePlayer(next, this.idleInput(++this.idleTick), FIXED_DT, true, this.idleIsCommand);
      if (this.mode === 'live') this.mode = 'starved';
    } else {
      for (const p of this.pending) updatePlayer(next, p.input, FIXED_DT);
      if (this.mode === 'starved') this.mode = 'live';
    }
    if (this.mode === 'blind' && nowMs !== null) this.mode = this.starvedBySnapshot ? 'starved' : 'live';

    const before = this.state;
    this.lastCorrection = before ? this.correct(before, next) : null;
    this.state = next;
  }

  /** Moves the visual offset so the drawn ship does not move when the simulation does, unless it should be seen to. */
  private correct(before: PlayerState, next: PlayerState): Correction {
    const px = Math.hypot(before.position.x - next.position.x, before.position.y - next.position.y);
    const dx = before.position.x + this.errorX - next.position.x;
    const dy = before.position.y + this.errorY - next.position.y;
    const distance = Math.hypot(dx, dy);
    const event = before.lives !== next.lives || (next.isRespawning && !before.isRespawning);
    if (this.strategy.smoothing === 'legacy') {
      // Unchanged from the original, which did not tell events apart; `event` is only reported.
      if (distance > 0.5) this.corrections++;
      if (distance < LEGACY_SNAP_PX) {
        this.errorX = dx;
        this.errorY = dy;
        return { px, shownPx: 0, event };
      }
      this.errorX = 0;
      this.errorY = 0;
      if (!event) this.snaps++;
      return { px, shownPx: distance, event };
    }
    const turn = angleDiff(before.rotation + this.errorRotation, next.rotation);
    if (event) {
      this.errorX = 0;
      this.errorY = 0;
      this.errorRotation = 0;
      return { px, shownPx: distance, event: true };
    }
    if (distance > 0.5) this.corrections++;
    this.errorRotation = Math.abs(turn) <= SNAP_DEG ? turn : 0;
    if (distance <= SNAP_PX) {
      this.errorX = dx;
      this.errorY = dy;
      return { px, shownPx: 0, event: false };
    }
    this.errorX = 0;
    this.errorY = 0;
    this.snaps++;
    return { px, shownPx: distance, event: false };
  }

  /** Fades the visual correction; call once per rendered frame. */
  decay(dt: number): void {
    if (this.strategy.smoothing === 'legacy') {
      const k = Math.exp(-LEGACY_RATE * dt);
      this.errorX *= k;
      this.errorY *= k;
      if (Math.abs(this.errorX) < 0.01) this.errorX = 0;
      if (Math.abs(this.errorY) < 0.01) this.errorY = 0;
      return;
    }
    const distance = Math.hypot(this.errorX, this.errorY);
    if (distance > 0) {
      const step = Math.min(distance, Math.max(BLEND_MIN_PX_PER_S * dt, Math.min(BLEND_MAX_PX_PER_S * dt, distance * (1 - Math.exp(-BLEND_RATE * dt)))));
      const k = (distance - step) / distance;
      this.errorX *= k;
      this.errorY *= k;
      if (distance - step < 0.01) this.errorX = this.errorY = 0;
    }
    const turn = Math.abs(this.errorRotation);
    if (turn > 0) {
      const step = Math.min(turn, Math.max(BLEND_MIN_DEG_PER_S * dt, Math.min(BLEND_MAX_DEG_PER_S * dt, turn * (1 - Math.exp(-BLEND_RATE * dt)))));
      this.errorRotation = turn - step < 0.01 ? 0 : this.errorRotation * ((turn - step) / turn);
    }
  }

  /** Where the ship is drawn: the simulation plus the correction still being blended. */
  drawn(): PlayerState | null {
    const s = this.state;
    if (!s) return null;
    return {
      ...s,
      position: { x: s.position.x + this.errorX, y: s.position.y + this.errorY },
      rotation: (((s.rotation + this.errorRotation) % 360) + 360) % 360,
    };
  }
}
