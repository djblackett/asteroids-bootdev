import { SERVER_TICK_RATE } from '../protocol';
import type { DecodedSnapshot } from '../snapshotCodec';

/**
 * Estimates the server's tick from snapshot arrivals. Each arrival gives `serverTick - localTime`, delayed by however long that
 * packet travelled: the least-delayed packets give the highest value, so the estimate jumps up to any higher sample and only creeps
 * down (to follow real clock drift or a server stall) by 2 % of the difference per snapshot.
 */
export class ServerClock {
  private offset: number | null = null;

  observe(tick: number, nowMs: number): void {
    const sample = tick - (nowMs * SERVER_TICK_RATE) / 1000;
    if (this.offset === null || sample > this.offset) this.offset = sample;
    else this.offset += (sample - this.offset) * 0.02;
  }

  get synced(): boolean {
    return this.offset !== null;
  }

  /** The server's tick right now, fractional. */
  serverTick(nowMs: number): number {
    return (nowMs * SERVER_TICK_RATE) / 1000 + (this.offset ?? 0);
  }

  reset(): void {
    this.offset = null;
  }
}

/**
 * Other ships, asteroids, UFOs and everything else are drawn this far in the past (100 ms, three snapshots at 30 Hz), between two
 * snapshots the client already has, so they move smoothly even when packets arrive unevenly.
 */
export const INTERPOLATION_DELAY_TICKS = 6;

export interface Bracket {
  from: DecodedSnapshot;
  to: DecodedSnapshot;
  /** 0 at `from`, 1 at `to`. */
  alpha: number;
}

/** The snapshots of the current round, oldest first, about one second's worth. */
export class SnapshotBuffer {
  readonly snapshots: DecodedSnapshot[] = [];

  push(snapshot: DecodedSnapshot): void {
    const last = this.newest;
    if (last && snapshot.round !== last.round) this.snapshots.length = 0;
    // TCP keeps order, but a resumed connection may replay a tick: never go backwards.
    if (last && snapshot.round === last.round && snapshot.tick <= last.tick) return;
    this.snapshots.push(snapshot);
    if (this.snapshots.length > 40) this.snapshots.splice(0, this.snapshots.length - 40);
  }

  get newest(): DecodedSnapshot | undefined {
    return this.snapshots[this.snapshots.length - 1];
  }

  clear(): void {
    this.snapshots.length = 0;
  }

  /** The two snapshots around `tick` (clamped to the oldest / newest when it lies outside them). */
  bracket(tick: number): Bracket | null {
    const list = this.snapshots;
    const first = list[0];
    const last = list[list.length - 1];
    if (!first || !last) return null;
    if (tick <= first.tick) return { from: first, to: first, alpha: 0 };
    if (tick >= last.tick) return { from: last, to: last, alpha: 0 };
    for (let i = list.length - 1; i > 0; i--) {
      const from = list[i - 1] as DecodedSnapshot;
      const to = list[i] as DecodedSnapshot;
      if (from.tick <= tick) return { from, to, alpha: (tick - from.tick) / (to.tick - from.tick) };
    }
    return { from: first, to: first, alpha: 0 };
  }
}

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Interpolates degrees the short way round. */
export function lerpAngle(a: number, b: number, t: number): number {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return (((a + d * t) % 360) + 360) % 360;
}
