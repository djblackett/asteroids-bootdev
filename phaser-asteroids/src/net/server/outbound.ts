import type { SimEvent } from '../../core/game';
import { SNAPSHOT_EVERY_TICKS } from '../protocol';

/**
 * How the server sends to one connection (docs/multiplayer-congestion.md).
 *
 * - `legacy`: every message is written the moment it exists, as before. A link slower than the game queues snapshots without
 *   limit (in the WebSocket library, Node's socket buffer and the kernel's send buffer) and the client plays them seconds late.
 * - `fresh`: two lanes. Reliable messages (welcome, room, errors, pongs, left) are written at once, in order, and never dropped.
 *   Snapshots are supersedable: at most one waits, and a newer one replaces it (its events are carried over). A waiting snapshot
 *   is written only when the socket has taken everything before it, when the client's acknowledgements say the path is not
 *   queueing, and at the snapshot rate the path can carry, which adapts (30 Hz down to 5 Hz).
 */
export type OutboundPolicy = 'legacy' | 'fresh';
export const OUTBOUND_POLICIES: readonly OutboundPolicy[] = ['legacy', 'fresh'];
export const DEFAULT_OUTBOUND_POLICY: OutboundPolicy = 'fresh';

/** A snapshot is written only while less than this waits in user space (the WebSocket library and Node's socket buffer). */
export const SEND_GATE_BYTES = 1024;
/** More than this waiting in user space means the client is not reading at all: the connection is closed, and it may resume. */
export const MAX_BUFFERED_BYTES = 1 << 20;
/**
 * The delivery window. The oldest snapshot in flight (written, not yet acknowledged) may be out for at most the path's base
 * round trip plus this, and all of them together may add up to what the path delivered recently times that: the most that can
 * be queued anywhere on the path, kernel and routers included, is about this much time's worth.
 */
export const WINDOW_BUDGET_MS = 300;
/** The delivery rate is measured over the last base round trip, and over at least this long (ms). */
export const RATE_SPAN_MS = 250;
/**
 * While the path shows no queue, twice the delivered volume may be in flight: after a slow spell (a drain, a throttled rate) the
 * rate can double each round trip instead of creeping back. As soon as acknowledgements show queueing, the factor is 1.
 */
export const WINDOW_GROWTH = 2;
/** Before the delivery rate is known (the first round trip or so of acknowledgements), at most this many snapshots in flight. */
export const INITIAL_WINDOW = 6;
/** Acknowledgements stopped for this long while the window is shut: one snapshot goes anyway, to restart them (a client gone blind). */
export const PROBE_MS = 500;
/** Queueing delay (ack round trip above the base) above which the snapshot rate is cut, and below which it is raised again. */
export const HIGH_QUEUE_MS = 100;
export const LOW_QUEUE_MS = 50;
/**
 * Queueing that stays above `LOW_QUEUE_MS` this long is checked: nothing new is written until everything in flight is
 * acknowledged, and the next snapshot then measures the path with nothing of ours queued on it. If that round trip is still more
 * than `LOW_QUEUE_MS` above the base, the path itself got longer and the base follows; if not, the queue was real and has been
 * drained. At most once per `DRAIN_EVERY_MS`. (A rise in delay alone cannot tell a longer path from a standing queue: only
 * draining can. Checking from `LOW_QUEUE_MS`, not `HIGH_QUEUE_MS`: a path 50 to 100 ms longer would otherwise read as a
 * standing queue for good, too high for the rate ever to rise again and too low to be checked; the packet lab caught it.)
 */
export const DRAIN_AFTER_MS = 1000;
export const DRAIN_EVERY_MS = 4000;
/** The slowest snapshot rate: one every this many server ticks (5 Hz). Slower links are paced by the window alone. */
export const MAX_INTERVAL_TICKS = 12;
/** The rate is raised at most this often (ms), and cut at most once per base round trip plus this. */
export const SPEEDUP_EVERY_MS = 250;
export const SLOWDOWN_GAP_MS = 100;
/** Weight of each new queueing sample in the smoothed estimate the rate follows (jitter alone should not move it). */
export const QUEUE_SMOOTHING = 0.25;
/** Events of snapshots that were superseded ride on the next one sent; beyond this many, the oldest go (they are sounds). */
export const MAX_CARRIED_EVENTS = 64;

/** One snapshot for one member: the frame up to its events, and the events. */
export interface SnapshotOffer {
  /** The room tick it shows. */
  tick: number;
  /** `{"t":"snap",…,"combo":[…]` (no closing brace): everything but the events. */
  body: string;
  events: readonly SimEvent[];
  /** `events` as JSON, shared by every member that has nothing carried over. */
  eventsJson: string;
}

export const snapshotFrame = (body: string, eventsJson: string): string => `${body},"ev":${eventsJson}}`;

/** What one connection's sending looks like (the lab reports it; tests read it). Counters only grow. */
export interface OutboundStats {
  offered: number;
  sent: number;
  /** Snapshots replaced by a newer one before they could be written. */
  superseded: number;
  /** Ticks a waiting snapshot was held: by the socket (user-space buffer above the gate), by the window, by the snapshot rate. */
  heldBySocket: number;
  heldByWindow: number;
  heldByRate: number;
  probes: number;
  /** Times everything in flight was let drain, to tell a longer path from a standing queue. */
  drains: number;
  snapshotBytes: number;
  reliableBytes: number;
  acks: number;
  /** Times the snapshot rate was cut, and raised. */
  slowdowns: number;
  speedups: number;
}

export interface OutboundView {
  stats: OutboundStats;
  /** Current snapshot interval (server ticks) and the base round trip and latest queueing estimate (ms; null before any ack). */
  intervalTicks: number;
  baseRttMs: number | null;
  queueMs: number | null;
  /** How long the oldest unacknowledged snapshot has been out (ms; 0 when none). */
  inflightMs: number;
  /** Snapshots written but not acknowledged, and their bytes; what the client acknowledged over the last second (kbit/s). */
  inflight: number;
  inflightBytes: number;
  deliveryKbps: number;
  /** User-space bytes waiting in the transport right now. */
  bufferedBytes: number;
  feedback: boolean;
}

export interface OutboundTransport {
  send(text: string, options?: { compress?: boolean }): void;
  /** Bytes written but not yet handed to the kernel (a WebSocket's `bufferedAmount`). Absent: always 0. */
  buffered?(): number;
}

interface Sent {
  tick: number;
  at: number;
  bytes: number;
  /** Written with nothing of ours in flight: its round trip is the path's own, with no queue of this connection's making. */
  clean: boolean;
}

const emptyStats = (): OutboundStats => ({
  offered: 0,
  sent: 0,
  superseded: 0,
  heldBySocket: 0,
  heldByWindow: 0,
  heldByRate: 0,
  probes: 0,
  drains: 0,
  snapshotBytes: 0,
  reliableBytes: 0,
  acks: 0,
  slowdowns: 0,
  speedups: 0,
});

/**
 * One connection's outgoing messages. It never blocks and never reads a clock of its own: the caller passes the server tick and
 * `now` gives milliseconds. Nothing here can slow the room or any other connection: a stuck client costs one waiting snapshot.
 */
export class Outbound {
  readonly stats = emptyStats();
  private pending: { offer: SnapshotOffer; carried: SimEvent[] | null } | null = null;
  private lastSentTick = Number.NEGATIVE_INFINITY;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private interval = SNAPSHOT_EVERY_TICKS;
  private changedAt = Number.NEGATIVE_INFINITY;
  /** Written and not yet acknowledged, oldest first, and their bytes. */
  private readonly unacked: Sent[] = [];
  private inflightBytes = 0;
  private ackedTick = -1;
  /** Bytes acknowledged, by when the acknowledgement arrived (the last few seconds). */
  private readonly delivered: Array<{ at: number; bytes: number }> = [];
  private firstAckAt: number | null = null;
  private lastAckAt = Number.NEGATIVE_INFINITY;
  private baseRtt: number | null = null;
  private queue: number | null = null;
  /** Since when the queueing estimate has been above `LOW_QUEUE_MS` without a break (null: it is not). */
  private elevatedSince: number | null = null;
  private draining = false;
  private lastDrainAt = Number.NEGATIVE_INFINITY;

  constructor(
    readonly policy: OutboundPolicy,
    private readonly transport: OutboundTransport,
    private readonly now: () => number,
  ) {}

  /** A message that must arrive (in order with the others). `compress: false` keeps a secret out of the compression context. */
  reliable(text: string, options?: { compress?: boolean }): void {
    this.stats.reliableBytes += text.length;
    this.transport.send(text, options);
  }

  /** Offers this tick's snapshot. `tick` is the server's tick. */
  offer(offer: SnapshotOffer, tick: number): void {
    this.stats.offered++;
    if (this.policy === 'legacy') {
      this.write(snapshotFrame(offer.body, offer.eventsJson), offer.tick, tick);
      return;
    }
    const before = this.pending;
    let carried: SimEvent[] | null = null;
    if (before) {
      this.stats.superseded++;
      carried = [...(before.carried ?? before.offer.events), ...offer.events];
      if (carried.length > MAX_CARRIED_EVENTS) carried.splice(0, carried.length - MAX_CARRIED_EVENTS);
    }
    this.pending = { offer, carried };
    this.trySend(tick, false);
  }

  /** Once per server tick, after the rooms: writes a waiting snapshot if it may go now. */
  flush(tick: number): void {
    if (this.pending) this.trySend(tick, true);
  }

  /** The client has every snapshot up to room tick `tick` (it says so in `in` and `ack` messages). */
  ack(tick: number): void {
    if (this.policy === 'legacy' || tick <= this.ackedTick) return;
    const newest = this.unacked[this.unacked.length - 1];
    // A tick this connection never sent cannot be acknowledged: ignore it rather than trust it.
    if (!newest || tick > newest.tick) return;
    const now = this.now();
    this.ackedTick = tick;
    this.stats.acks++;
    this.firstAckAt ??= now;
    this.lastAckAt = now;
    let acked: Sent | undefined;
    let bytes = 0;
    while (this.unacked.length && (this.unacked[0] as Sent).tick <= tick) {
      acked = this.unacked.shift() as Sent;
      bytes += acked.bytes;
    }
    this.inflightBytes -= bytes;
    this.delivered.push({ at: now, bytes });
    if (acked && acked.tick === tick) this.sample(now - acked.at, acked.clean);
  }

  view(): OutboundView {
    const now = this.now();
    return {
      stats: { ...this.stats },
      intervalTicks: this.interval,
      baseRttMs: this.baseRtt,
      queueMs: this.queue,
      inflightMs: this.unacked.length ? now - (this.unacked[0] as Sent).at : 0,
      inflight: this.unacked.length,
      inflightBytes: this.inflightBytes,
      deliveryKbps: this.deliveryRate(now) * 8,
      bufferedBytes: this.transport.buffered?.() ?? 0,
      feedback: this.baseRtt !== null,
    };
  }

  private trySend(tick: number, flushing: boolean): void {
    const pending = this.pending;
    if (!pending) return;
    if ((this.transport.buffered?.() ?? 0) > SEND_GATE_BYTES) {
      if (flushing) this.stats.heldBySocket++;
      return;
    }
    if (tick - this.lastSentTick < this.interval) {
      if (flushing) this.stats.heldByRate++;
      return;
    }
    const now = this.now();
    let probe = false;
    if (this.draining && this.unacked.length === 0) this.draining = false;
    const shut = this.windowShut(now, pending.offer.body.length);
    if (shut) {
      // Only a full window says the path is congested; one that is draining or still learning the rate does not.
      if (shut === 'full') this.slowDown(now);
      if (now - this.lastAckAt < PROBE_MS || now - this.lastSentAt < PROBE_MS) {
        if (flushing) this.stats.heldByWindow++;
        return;
      }
      probe = true;
    }
    this.pending = null;
    if (probe) this.stats.probes++;
    this.write(snapshotFrame(pending.offer.body, pending.carried ? JSON.stringify(pending.carried) : pending.offer.eventsJson), pending.offer.tick, tick);
  }

  private write(frame: string, roomTick: number, tick: number): void {
    const now = this.now();
    this.stats.sent++;
    this.stats.snapshotBytes += frame.length;
    this.lastSentTick = tick;
    this.lastSentAt = now;
    if (this.policy === 'fresh') {
      this.unacked.push({ tick: roomTick, at: now, bytes: frame.length, clean: this.unacked.length === 0 });
      this.inflightBytes += frame.length;
      // A client that never acknowledges keeps only the recent past here.
      if (this.unacked.length > 256) this.inflightBytes -= (this.unacked.shift() as Sent).bytes;
    }
    this.transport.send(frame);
  }

  /** What the client acknowledged over the last base round trip (and at least `RATE_SPAN_MS`), in bytes per ms. */
  private deliveryRate(now: number): number {
    while (this.delivered.length && now - (this.delivered[0] as { at: number }).at > 5000) this.delivered.shift();
    const span = Math.max(RATE_SPAN_MS, this.baseRtt ?? 0);
    let bytes = 0;
    for (const d of this.delivered) if (now - d.at <= span) bytes += d.bytes;
    return bytes / span;
  }

  /**
   * Whether writing `bytes` more would put more in flight than the path can hold without a queue beyond the budget, and why:
   * `full` (it would), `draining`, or `initial` (the rate is not known yet). False: it may go.
   */
  private windowShut(now: number, bytes: number): 'full' | 'draining' | 'initial' | false {
    if (this.baseRtt === null || this.unacked.length === 0) return false;
    if (this.draining) return 'draining';
    const limit = this.baseRtt + WINDOW_BUDGET_MS;
    if (now - (this.unacked[0] as Sent).at > limit) return 'full';
    // The rate means something once acknowledgements have come for a whole span.
    if (this.firstAckAt === null || now - this.firstAckAt < Math.max(RATE_SPAN_MS, this.baseRtt)) return this.unacked.length >= INITIAL_WINDOW ? 'initial' : false;
    const growth = this.queue !== null && this.queue < LOW_QUEUE_MS ? WINDOW_GROWTH : 1;
    return this.inflightBytes + bytes > this.deliveryRate(now) * limit * growth ? 'full' : false;
  }

  /**
   * One acknowledgement's round trip: the snapshot's way down, the client's wait for its next message (up to two ticks) and the
   * way back up. The lowest seen is the path's base, and what is above it is queueing. A clean sample (nothing else of ours
   * was in flight when it was written) more than `LOW_QUEUE_MS` above the base means the path itself got longer (a new route, a slower radio):
   * the base follows it, or every snapshot after would look queued and the rate would stay cut. Queueing that will not go away
   * is checked by draining (`DRAIN_AFTER_MS`), which makes the next sample clean.
   */
  private sample(rtt: number, clean: boolean): void {
    const now = this.now();
    if (this.baseRtt === null || rtt < this.baseRtt) this.baseRtt = rtt;
    else if (clean && rtt > this.baseRtt + LOW_QUEUE_MS) this.baseRtt = rtt;
    const queue = rtt - this.baseRtt;
    // Queueing only ever adds delay, so one low sample proves the queue has drained; high ones are smoothed against jitter.
    this.queue = this.queue === null || queue < LOW_QUEUE_MS ? queue : this.queue + (queue - this.queue) * QUEUE_SMOOTHING;
    if (this.queue > HIGH_QUEUE_MS) this.slowDown(now);
    if (this.queue > LOW_QUEUE_MS) {
      this.elevatedSince ??= now;
      if (now - this.elevatedSince >= DRAIN_AFTER_MS && now - this.lastDrainAt >= DRAIN_EVERY_MS) {
        this.draining = true;
        this.lastDrainAt = now;
        this.elevatedSince = null;
        this.stats.drains++;
      }
    } else {
      this.elevatedSince = null;
      if (this.interval > SNAPSHOT_EVERY_TICKS && now - this.changedAt >= SPEEDUP_EVERY_MS) {
        this.interval = Math.max(SNAPSHOT_EVERY_TICKS, Math.floor((this.interval * 2) / 3));
        this.changedAt = now;
        this.stats.speedups++;
      }
    }
  }

  private slowDown(now: number): void {
    if (this.interval >= MAX_INTERVAL_TICKS || now - this.changedAt < (this.baseRtt ?? 0) + SLOWDOWN_GAP_MS) return;
    this.interval = Math.min(MAX_INTERVAL_TICKS, Math.ceil(this.interval * 1.5));
    this.changedAt = now;
    this.stats.slowdowns++;
  }
}
