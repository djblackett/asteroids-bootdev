/** Measurement helpers shared by the lab's browser probe and its report writer. Pure. */

export interface Stats {
  n: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function stats(values: readonly number[]): Stats | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  // Nearest rank: the smallest value with at least this share of the samples at or below it.
  const rank = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
  let sum = 0;
  for (const v of sorted) sum += v;
  return { n: sorted.length, mean: sum / sorted.length, p50: rank(0.5), p95: rank(0.95), p99: rank(0.99), max: sorted[sorted.length - 1] as number };
}

/** One drawn entity in one frame. */
export interface Drawn {
  key: string;
  x: number;
  y: number;
  /** Fastest it can legitimately move (px/s). Without it, the expected movement is that of the previous frame. */
  maxSpeed?: number;
  /**
   * The movement time this frame's position covers, where that is not the frame's own length: the predicted ship advances in
   * whole simulation ticks, so below 60 fps some frames rightly hold two.
   */
  seconds?: number;
  /** A change (a respawn, a revive) excuses a jump: it is meant to be seen. */
  epoch?: string;
}

/** A frame's jump must exceed physically possible movement by this much before it counts (px). */
export const JUMP_TOLERANCE = 8;

export interface Jump {
  key: string;
  /** How far beyond the expected movement it went (px). */
  excess: number;
}

/**
 * Finds visible positional discontinuities in what was actually drawn. A ship has a top speed, so moving further than that in one
 * frame is a jump. Asteroids and shots fly in straight lines at unknown speeds, so for them a jump is a departure from the
 * previous frame's velocity. Entities that appear or disappear are not jumps.
 */
export class JumpDetector {
  private last = new Map<string, { x: number; y: number; vx: number; vy: number; moved: boolean; epoch: string }>();

  reset(): void {
    this.last.clear();
  }

  update(entities: readonly Drawn[], dtSeconds: number): Jump[] {
    const jumps: Jump[] = [];
    const next: JumpDetector['last'] = new Map();
    for (const e of entities) {
      const before = this.last.get(e.key);
      const epoch = e.epoch ?? '';
      let vx = 0;
      let vy = 0;
      let moved = false;
      if (before && before.epoch === epoch && dtSeconds > 0) {
        const dx = e.x - before.x;
        const dy = e.y - before.y;
        let excess = 0;
        if (e.maxSpeed !== undefined) excess = Math.hypot(dx, dy) - e.maxSpeed * (e.seconds ?? dtSeconds) * 1.25;
        else if (before.moved) excess = Math.hypot(dx - before.vx * dtSeconds, dy - before.vy * dtSeconds);
        if (excess > JUMP_TOLERANCE) jumps.push({ key: e.key, excess });
        // The movement of a jump says nothing about the velocity: the next frame is used to measure it afresh, not judged.
        if (excess <= JUMP_TOLERANCE) {
          vx = dx / dtSeconds;
          vy = dy / dtSeconds;
          moved = true;
        }
      }
      next.set(e.key, { x: e.x, y: e.y, vx, vy, moved, epoch });
    }
    this.last = next;
    return jumps;
  }
}

/** Everything a lab client measured since its last report. */
export interface ClientSample {
  frameMs: number[];
  /** True age of the newest snapshot at each drawn frame, from the server's own tick clock. */
  snapshotAgeMs: number[];
  /** How much buffered snapshot time lies ahead of the interpolation point; negative means it ran dry. */
  bufferMs: number[];
  /** Predicted position of input N minus the server's position after input N (px). */
  predictionErrorPx: number[];
  /** How far the local ship's predicted position moved when a snapshot was reconciled (px). */
  reconcilePx: number[];
  /** Of those, the corrections: over 0.5 px, respawns and hits excluded (px). */
  correctionPx: number[];
  /** Corrections drawn at once instead of blended (px). */
  snapPx: number[];
  /** Frames flying, and of those, frames with the controls held (prediction not live). */
  flyingFrames: number;
  heldFrames: number;
  /** Stretches with the controls held that ended in this sample (ms). */
  holdMs: number[];
  /** Visible jumps: excess distance (px). */
  ownJumpsPx: number[];
  remoteJumpsPx: number[];
  worldJumpsPx: number[];
  /** Time between consecutive snapshot arrivals. */
  snapshotGapMs: number[];
  rttMs: number | null;
  snapshots: number;
  unacked: number;
}

export const emptySample = (): ClientSample => ({
  frameMs: [],
  snapshotAgeMs: [],
  bufferMs: [],
  predictionErrorPx: [],
  reconcilePx: [],
  correctionPx: [],
  snapPx: [],
  flyingFrames: 0,
  heldFrames: 0,
  holdMs: [],
  ownJumpsPx: [],
  remoteJumpsPx: [],
  worldJumpsPx: [],
  snapshotGapMs: [],
  rttMs: null,
  snapshots: 0,
  unacked: 0,
});
