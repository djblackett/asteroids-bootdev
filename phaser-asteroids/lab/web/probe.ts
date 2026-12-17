/**
 * Watches a live `OnlineGame` from outside, by wrapping methods on that one instance, and measures what the player would see. The
 * game code is not changed and does not know it is being watched.
 */
import { BOOST_SPEED_MULTIPLIER, PLAYER_SPEED, SCREEN_HEIGHT, SCREEN_WIDTH } from '../../src/core/constants';
import type { OnlineFrame, OnlineGame } from '../../src/net/client/onlineGame';
import type { Bracket } from '../../src/net/client/timeline';
import { SERVER_TICK_RATE } from '../../src/net/protocol';
import { FIXED_DT } from '../../src/replay/constants';
import { JumpDetector, emptySample, type ClientSample, type Drawn } from '../shared/measure';

export interface ServerClockMark {
  tick: number;
  at: number;
}

interface Predicted {
  x: number;
  y: number;
  life: string;
}

const onScreen = (x: number, y: number): boolean => x >= 0 && x <= SCREEN_WIDTH && y >= 0 && y <= SCREEN_HEIGHT;
const lifeOf = (p: { lives: number; isRespawning: boolean }): string => `${p.lives}:${p.isRespawning}`;
/** After a boost is seen to end, the ship may still be drawn at boost speed for the interpolation delay. */
const BOOST_LINGER_MS = 500;

export class Probe {
  sample: ClientSample = emptySample();
  /** The frame the scene drew during this browser frame, if it drew one. */
  frame: OnlineFrame | null = null;
  bracket: Bracket | null = null;
  private readonly jumps = new JumpDetector();
  private readonly predicted = new Map<number, Predicted>();
  private readonly boostSeen = new Map<number, number>();
  private lastSnapshotAt: number | null = null;
  private round = -1;
  /** When the frame being measured, and the one before it, asked for the render time: what positions actually depend on. */
  private sampledAt = 0;
  private previousSampledAt: number | null = null;
  /** Ticks of the local ship predicted since the last measured frame. */
  private ticks = 0;
  /** When the current stretch of held controls began. */
  private heldSince: number | null = null;

  constructor(readonly online: OnlineGame) {
    const frame = online.frame.bind(online);
    online.frame = () => {
      this.sampledAt = performance.now();
      return (this.frame = frame());
    };

    const bracket = online.buffer.bracket.bind(online.buffer);
    online.buffer.bracket = (tick) => (this.bracket = bracket(tick));

    const predictor = online.predictor;
    const apply = predictor.applyLocal.bind(predictor);
    predictor.applyLocal = (seq, input) => {
      const result = apply(seq, input);
      this.ticks++;
      const s = predictor.state;
      if (s && seq !== null) this.predicted.set(seq, { x: s.position.x, y: s.position.y, life: lifeOf(s) });
      return result;
    };
    const reconcile = predictor.reconcile.bind(predictor);
    predictor.reconcile = (server, ack, idle, nowMs) => {
      const before = predictor.state ? { ...predictor.state.position, life: lifeOf(predictor.state) } : null;
      // Where this client said the ship would be after input `ack`, against where the server says it is.
      const said = this.predicted.get(ack);
      if (server && said && said.life === lifeOf(server)) {
        this.sample.predictionErrorPx.push(Math.hypot(said.x - server.position.x, said.y - server.position.y));
      }
      for (const seq of this.predicted.keys()) if (seq <= ack) this.predicted.delete(seq);
      reconcile(server, ack, idle, nowMs);
      const after = predictor.state;
      if (before && after && before.life === lifeOf(after)) {
        this.sample.reconcilePx.push(Math.hypot(after.position.x - before.x, after.position.y - before.y));
      }
      const c = predictor.lastCorrection;
      if (c && !c.event && c.px > 0.5) {
        this.sample.correctionPx.push(c.px);
        if (c.shownPx > 0) this.sample.snapPx.push(c.shownPx);
      }
    };
    const reset = predictor.reset.bind(predictor);
    predictor.reset = () => {
      this.predicted.clear();
      reset();
    };

    online.conn.on((m) => {
      if (m.t !== 'snap') return;
      const now = performance.now();
      if (this.lastSnapshotAt !== null) this.sample.snapshotGapMs.push(now - this.lastSnapshotAt);
      this.lastSnapshotAt = now;
      this.sample.snapshots++;
    });
  }

  /** Once per browser frame, after the game has drawn. */
  measure(frameMs: number, server: ServerClockMark | null): void {
    const ticks = this.ticks;
    this.ticks = 0;
    this.sample.frameMs.push(frameMs);
    const frame = this.frame;
    const newest = this.online.buffer.newest;
    this.sample.rttMs = this.online.conn.rttMs;
    this.sample.unacked = this.online.predictor.unacknowledged;
    if (!frame || !newest || this.online.room?.phase !== 'playing') {
      this.jumps.reset();
      this.previousSampledAt = null;
      return;
    }
    if (frame.round !== this.round) {
      this.round = frame.round;
      this.jumps.reset();
    }
    if (server) {
      const serverTick = server.tick + ((Date.now() - server.at) * SERVER_TICK_RATE) / 1000;
      this.sample.snapshotAgeMs.push(Math.max(0, ((serverTick - newest.tick) * 1000) / SERVER_TICK_RATE));
    }
    this.sample.bufferMs.push(((newest.tick - this.online.renderTick()) * 1000) / SERVER_TICK_RATE);
    if (frame.me && this.online.driving) {
      const now = performance.now();
      this.sample.flyingFrames++;
      if (this.online.predictor.mode !== 'live') {
        this.sample.heldFrames++;
        this.heldSince ??= now;
      } else if (this.heldSince !== null) {
        this.sample.holdMs.push(now - this.heldSince);
        this.heldSince = null;
      }
    }
    const moved = this.previousSampledAt === null ? frameMs : this.sampledAt - this.previousSampledAt;
    this.previousSampledAt = this.sampledAt;
    for (const jump of this.jumps.update(this.entities(frame, ticks), moved / 1000)) {
      const list = jump.key === `s${frame.myShip}` ? this.sample.ownJumpsPx : jump.key.startsWith('s') ? this.sample.remoteJumpsPx : this.sample.worldJumpsPx;
      list.push(jump.excess);
    }
  }

  private entities(frame: OnlineFrame, ticks: number): Drawn[] {
    const now = performance.now();
    const out: Drawn[] = [];
    for (const ship of frame.world.players) {
      if (ship.lives <= 0 || !onScreen(ship.position.x, ship.position.y)) continue;
      if (ship.boost.active) this.boostSeen.set(ship.playerNumber, now);
      const boosted = now - (this.boostSeen.get(ship.playerNumber) ?? -Infinity) < BOOST_LINGER_MS;
      out.push({
        key: `s${ship.playerNumber}`,
        x: ship.position.x,
        y: ship.position.y,
        maxSpeed: PLAYER_SPEED * (boosted ? BOOST_SPEED_MULTIPLIER : 1),
        epoch: lifeOf(ship),
        ...(ship.playerNumber === frame.myShip && { seconds: ticks * FIXED_DT }),
      });
    }
    // Asteroids are drawn in the order of the snapshot they are interpolated towards, which is where their ids are.
    const ids = this.bracket?.to.asteroids ?? [];
    frame.world.asteroids.forEach((a, i) => {
      const id = ids[i]?.id;
      if (id !== undefined && !a.dying && onScreen(a.position.x, a.position.y)) out.push({ key: `a${id}`, x: a.position.x, y: a.position.y });
    });
    return out;
  }

  /** What has been measured since the last call. */
  take(): ClientSample {
    const taken = this.sample;
    this.sample = emptySample();
    this.sample.rttMs = taken.rttMs;
    return taken;
  }
}
