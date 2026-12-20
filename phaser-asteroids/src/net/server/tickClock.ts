import { SERVER_TICK_RATE } from '../protocol';

/**
 * A clock that moves only when the server ticks: `now()` is milliseconds of server time, and a timeout fires on the first tick at
 * or after its time. It lets a simulated network link (the lab's `Shaper`) run inside a server that tests step by hand, and keeps
 * a delayed bot exactly as deterministic as everything else in the tick. Structurally the lab's `Clock`.
 */
export class TickClock {
  private tick = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return (this.tick * 1000) / SERVER_TICK_RATE;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now() + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /** One server tick later: runs what has come due, in order of time (a callback may set further timers). */
  advance(): void {
    this.tick++;
    const now = this.now();
    for (let guard = 0; guard < 1000; guard++) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.timers) if (entry[1].at <= now + 1e-9 && (due === null || entry[1].at < due[1].at)) due = entry;
      if (!due) return;
      this.timers.delete(due[0]);
      due[1].fn();
    }
  }

  get pending(): number {
    return this.timers.size;
  }
}
