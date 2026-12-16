/** What happened to one player's seat on the server: losses, resumes, replacements and duplicates. */
export interface SeatView {
  id: string;
  connected: boolean;
  ship: number | null;
  score: number;
  lives: number;
}

const carried = (s: SeatView): string => (s.ship === null ? '' : ` [ship ${s.ship}, score ${s.score}, lives ${s.lives}]`);

export class SeatWatch {
  private current: SeatView | null = null;
  private duplicated = false;

  get connected(): boolean {
    return this.current?.connected ?? false;
  }

  /** `seats`: every seat held under the player's name right now. Returns what changed since the last call. */
  observe(seats: readonly SeatView[]): string[] {
    const events: string[] = [];
    if (seats.length > 1 && !this.duplicated) events.push(`DUPLICATE: ${seats.length} seats under this name`);
    if (seats.length === 1 && this.duplicated) events.push('duplicate seat gone');
    this.duplicated = seats.length > 1;

    // After a fresh rejoin the old seat lingers for the grace period: the connected one is the player.
    const next = seats.find((s) => s.connected) ?? seats[0] ?? null;
    const before = this.current;
    if (!next) {
      if (before) events.push('server removed the seat');
    } else if (!before) events.push('joined');
    else if (before.id !== next.id) events.push('rejoined in a new seat');
    else if (before.connected !== next.connected) events.push(`${next.connected ? 'resumed its seat' : 'connection lost (server side)'}${carried(next)}`);
    this.current = next;
    return events;
  }
}
