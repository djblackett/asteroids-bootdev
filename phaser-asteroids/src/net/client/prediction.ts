import { updatePlayer, type PlayerInput, type PlayerState, type PlayerUpdateResult } from '../../core/player';
import { FIXED_DT } from '../../replay/constants';

/** A correction bigger than this is a teleport (respawn, a wall), shown at once; smaller ones are blended away. */
const SNAP_DISTANCE = 60;
/** How fast a small correction fades (per second): about 90 % gone in 0.2 s. */
const SMOOTHING_RATE = 12;
/** Two seconds of unacknowledged input: the server has stopped answering, keep only the most recent. */
const MAX_PENDING = 120;

const clonePlayer = (p: PlayerState): PlayerState => structuredClone(p);

/**
 * Client-side prediction of the local ship. Every input this client sends is applied here at once with the very same
 * `updatePlayer` the server runs, so the ship answers the controls with no network delay. Each snapshot carries the server's state
 * of the ship after the last input it applied (`ack`); the prediction restarts from that and replays the inputs still in flight.
 * Movement is deterministic, so the replay lands where the prediction already was unless something only the server knows about
 * happened (a hit, a respawn, a bounce). Small differences are blended out over a few frames; large ones snap.
 */
export class Predictor {
  private pending: Array<{ seq: number; input: PlayerInput }> = [];
  /** The predicted ship (null while this client has no ship). */
  state: PlayerState | null = null;
  /** Visual-only offset still being blended away after a correction. */
  errorX = 0;
  errorY = 0;
  /** Corrections larger than a rounding error, for diagnostics and tests. */
  corrections = 0;

  reset(): void {
    this.pending = [];
    this.state = null;
    this.errorX = 0;
    this.errorY = 0;
  }

  get unacknowledged(): number {
    return this.pending.length;
  }

  /** One local tick of input, just sent to the server as `seq`. Returns what the ship did (shots, laser, boost) for local effects. */
  applyLocal(seq: number, input: PlayerInput): PlayerUpdateResult | null {
    if (!this.state) return null;
    this.pending.push({ seq, input });
    if (this.pending.length > MAX_PENDING) this.pending.splice(0, this.pending.length - MAX_PENDING);
    return updatePlayer(this.state, input, FIXED_DT);
  }

  /** A snapshot arrived: the server's ship after input `ack`. */
  reconcile(server: PlayerState | null, ack: number): void {
    if (!server) {
      this.reset();
      return;
    }
    this.pending = this.pending.filter((p) => p.seq > ack);
    const next = clonePlayer(server);
    for (const p of this.pending) updatePlayer(next, p.input, FIXED_DT);
    const before = this.state;
    if (before) {
      const dx = before.position.x + this.errorX - next.position.x;
      const dy = before.position.y + this.errorY - next.position.y;
      const distance = Math.hypot(dx, dy);
      if (distance > 0.5) this.corrections++;
      if (distance < SNAP_DISTANCE) {
        this.errorX = dx;
        this.errorY = dy;
      } else {
        this.errorX = 0;
        this.errorY = 0;
      }
    }
    this.state = next;
  }

  /** Fades the visual correction; call once per rendered frame. */
  decay(dt: number): void {
    const k = Math.exp(-SMOOTHING_RATE * dt);
    this.errorX *= k;
    this.errorY *= k;
    if (Math.abs(this.errorX) < 0.01) this.errorX = 0;
    if (Math.abs(this.errorY) < 0.01) this.errorY = 0;
  }
}
