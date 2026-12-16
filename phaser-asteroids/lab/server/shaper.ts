/**
 * One direction of one impaired link. Items (messages or byte chunks) pass through a bandwidth queue, then a delay line, and come
 * out in the order they went in. Conditions are read live, so a change applies to whatever is still queued.
 */
import type { Link } from '../shared/conditions';
import type { Rng } from '../../src/core/rng';

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

interface Item {
  bytes: number;
  deliver: () => void;
  queuedAt: number;
}

/** A message-layer queue beyond this drops what may be dropped, as an overloaded sender eventually must. */
export const QUEUE_LIMIT_BYTES = 4 * 1024 * 1024;

export class Shaper {
  private readonly waiting: Item[] = [];
  private readonly flying: Array<{ at: number; item: Item }> = [];
  private linkFreeAt = 0;
  private lastArrival = 0;
  private timer: unknown = null;
  queuedBytes = 0;
  delivered = 0;
  deliveredBytes = 0;
  dropped = 0;

  constructor(
    private readonly link: () => Link,
    private readonly stalled: () => boolean,
    private readonly rng: Rng,
    private readonly clock: Clock = realClock,
  ) {}

  /** `droppable`: may be lost (by the loss setting, or when the queue is hopelessly long). */
  push(bytes: number, deliver: () => void, droppable = false): void {
    const { lossPct } = this.link();
    if (droppable && ((lossPct > 0 && this.rng() * 100 < lossPct) || this.queuedBytes > QUEUE_LIMIT_BYTES)) {
      this.dropped++;
      return;
    }
    this.queuedBytes += bytes;
    this.waiting.push({ bytes, deliver, queuedAt: this.clock.now() });
    this.pump();
  }

  /** Conditions changed: look again. */
  poke(): void {
    this.pump();
  }

  /** The connection is gone: what was in flight is lost. */
  clear(): void {
    this.waiting.length = 0;
    this.flying.length = 0;
    this.queuedBytes = 0;
    this.linkFreeAt = 0;
    this.lastArrival = 0;
    this.cancel();
  }

  private cancel(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private pump(): void {
    this.cancel();
    if (this.stalled()) return;
    const now = this.clock.now();
    let next = Infinity;
    // Bandwidth: one item on the wire at a time.
    while (this.waiting.length > 0) {
      const item = this.waiting[0] as Item;
      const { bandwidthKbps, latencyMs, jitterMs } = this.link();
      // kbit/s is bits per millisecond.
      const departs = Math.max(item.queuedAt, this.linkFreeAt) + (bandwidthKbps > 0 ? (item.bytes * 8) / bandwidthKbps : 0);
      if (departs > now) {
        next = departs;
        break;
      }
      this.waiting.shift();
      this.linkFreeAt = departs;
      const delay = Math.max(0, latencyMs + (jitterMs > 0 ? jitterMs * (this.rng() * 2 - 1) : 0));
      // Never overtake: a late item holds back those behind it (head-of-line blocking, as on TCP).
      this.lastArrival = Math.max(this.lastArrival, departs + delay);
      this.flying.push({ at: this.lastArrival, item });
    }
    while (this.flying.length > 0 && (this.flying[0] as { at: number }).at <= now) {
      const { item } = this.flying.shift() as { item: Item };
      this.queuedBytes -= item.bytes;
      this.delivered++;
      this.deliveredBytes += item.bytes;
      item.deliver();
    }
    const head = this.flying[0];
    if (head) next = Math.min(next, head.at);
    // `deliver` may have pushed or cleared and set a timer of its own.
    this.cancel();
    if (next !== Infinity) this.timer = this.clock.setTimeout(() => this.pump(), Math.max(0, next - this.clock.now()));
  }
}
