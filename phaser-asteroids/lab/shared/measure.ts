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
  /** How long the stretch of held controls still going when this sample was taken has lasted (ms; 0 if none). */
  holdOpenMs: number;
  /** Visible jumps: excess distance (px). */
  ownJumpsPx: number[];
  remoteJumpsPx: number[];
  worldJumpsPx: number[];
  /** Other players' shots (a shot flies straight at a steady speed: any departure is a jump). */
  shotJumpsPx: number[];
  /** Time between consecutive snapshot arrivals. */
  snapshotGapMs: number[];
  /** Remote entities (src/net/client/interpolation.ts), each drawn frame while playing. How far behind the server's clock the world was drawn (ms). */
  renderDelayMs: number[];
  /** Drawn frames; of those, frames drawn past the newest snapshot (an underrun), and frames with something held (beyond its extrapolation bound). */
  drawnFrames: number;
  underrunFrames: number;
  holdingFrames: number;
  /** Underruns that ended in this sample: how long each lasted (ms). One cut short by a reconnect or the round's end counts as ended. */
  underrunMs: number[];
  /** How long the underrun still going when this sample was taken has lasted (ms; 0 if none). */
  underrunOpenMs: number;
  /** Remote ships and asteroids: drawn position against the server's at the drawn tick (px; a ship in another life is skipped). */
  remoteErrorPx: number[];
  worldErrorPx: number[];
  /** After each underrun: how long until every remote ship and asteroid was back within reach of the truth (ms). */
  recoveryMs: number[];
  rttMs: number | null;
  snapshots: number;
  unacked: number;
  /**
   * Time between the lab's own clock messages (sent every 50 ms over its never-impaired channel) arriving at this page. Much
   * longer than 50 ms means the browser itself stalled, whatever the game's link was doing.
   */
  controlGapMs: number[];
  /** How long the page was hidden (window minimized, on another desktop, screen locked) since the last sample: nothing is drawn then. */
  hiddenMs: number;
  /**
   * Combat (docs/multiplayer-combat.md): this page's own projectiles first drawn since the last sample, and how many of them it drew
   * touching another (not respawning) ship. Kept whatever the browser did, as the server's own count is.
   */
  ownShots?: number;
  seenHits?: number;
  /** Those seen hits by round and snapshot id (`round:id`), to be matched against the server's, shot by shot. */
  seenHitIds?: string[];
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
  holdOpenMs: 0,
  ownJumpsPx: [],
  remoteJumpsPx: [],
  worldJumpsPx: [],
  shotJumpsPx: [],
  snapshotGapMs: [],
  renderDelayMs: [],
  drawnFrames: 0,
  underrunFrames: 0,
  holdingFrames: 0,
  underrunMs: [],
  underrunOpenMs: 0,
  remoteErrorPx: [],
  worldErrorPx: [],
  recoveryMs: [],
  rttMs: null,
  snapshots: 0,
  unacked: 0,
  controlGapMs: [],
  hiddenMs: 0,
  ownShots: 0,
  seenHits: 0,
  seenHitIds: [],
});
