import type { ShipRewind } from '../../core/game';
import { SERVER_TICK_RATE } from '../protocol';

/**
 * Lag compensation for ship-versus-ship combat (docs/multiplayer-combat.md). A shooter aims at other ships as its screen draws them,
 * which is in the past: other ships are interpolated behind the server, while the shooter's own ship (and so its shots) is predicted
 * ahead of it. Compensation judges a shot or beam against where the other ships were at the moment the shooter's screen showed, up
 * to a cap, instead of where they are on the server when the command arrives.
 *
 * `null` is none (the server judges everything in its own present).
 */
export interface LagCompensation {
  /** The most a shot or beam is judged in the past (ms). Beyond it, the shooter has to lead by the rest. */
  capMs: number;
  /** Projectiles: rewound for their whole flight (`flight`), or only while young, fading to none over `fadeMs` of flight (`fade`). */
  shots: 'off' | 'flight' | 'fade';
  /** For `fade`: the flight time over which a shot's rewind falls to nothing (ms). */
  fadeMs: number;
  /** Laser Beams: rewound for their whole life. */
  lasers: boolean;
}

/**
 * What a server uses unless told otherwise (docs/multiplayer-combat.md, "Choosing the cap"): shots and beams, rewound up to 250 ms.
 * That covers the whole view lag of connections up to about a 140 ms round trip (100 ms of interpolation, half the round trip, the
 * input cushion), where the combat lab found shooters' screens and the server agreeing on 93-100% of hits; past it, a shooter leads
 * by the rest, and a target is never judged further back than this however a client reports its view.
 */
export const DEFAULT_LAG_COMPENSATION: LagCompensation = { capMs: 250, shots: 'flight', fadeMs: 0, lasers: true };

/** The simulation's form of it, in ticks. */
export function shipRewindOf(c: LagCompensation): ShipRewind {
  return { capTicks: (c.capMs * SERVER_TICK_RATE) / 1000, shots: c.shots, fadeTicks: (c.fadeMs * SERVER_TICK_RATE) / 1000, lasers: c.lasers };
}

export const COMPENSATION_NAMES = ['none', 'rewind', 'laser', 'fade'] as const;

/**
 * Parses a lab or command-line name: `none`; `rewind:<cap ms>` (shots and beams); `laser:<cap ms>` (beams only); `fade:<cap ms>:<fade
 * ms>` (beams, and shots fading over their flight). Throws on anything else.
 */
export function parseCompensation(text: string): LagCompensation | null {
  const [name, cap, fade] = text.split(':');
  if (name === 'none' && cap === undefined) return null;
  const capMs = Number(cap);
  if (!Number.isFinite(capMs) || capMs <= 0 || capMs > 1000) throw new Error(`lag compensation "${text}": the cap is 1 to 1000 ms`);
  switch (name) {
    case 'rewind':
      return { capMs, shots: 'flight', fadeMs: 0, lasers: true };
    case 'laser':
      return { capMs, shots: 'off', fadeMs: 0, lasers: true };
    case 'fade': {
      const fadeMs = Number(fade);
      if (!Number.isFinite(fadeMs) || fadeMs <= 0) throw new Error(`lag compensation "${text}": fade needs a duration, fade:<cap>:<ms>`);
      return { capMs, shots: 'fade', fadeMs, lasers: true };
    }
    default:
      throw new Error(`lag compensation "${text}": one of ${COMPENSATION_NAMES.join(', ')}`);
  }
}

export function compensationName(c: LagCompensation | null): string {
  if (!c) return 'none';
  if (c.shots === 'off') return `laser:${c.capMs}`;
  if (c.shots === 'fade') return `fade:${c.capMs}:${c.fadeMs}`;
  return `rewind:${c.capMs}`;
}
