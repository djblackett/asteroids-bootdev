/**
 * Watches a live `OnlineGame` from outside, by wrapping methods on that one instance, and measures what the player would see. The
 * game code is not changed and does not know it is being watched.
 */
import { BOOST_SPEED_MULTIPLIER, PLAYER_RADIUS, PLAYER_SPEED, SCREEN_HEIGHT, SCREEN_WIDTH, SHOT_RADIUS } from '../../src/core/constants';
import type { RemoteRenderInfo } from '../../src/net/client/interpolation';
import type { OnlineFrame, OnlineGame } from '../../src/net/client/onlineGame';
import type { Bracket } from '../../src/net/client/timeline';
import { SERVER_TICK_RATE, SHIP_RESPAWNING } from '../../src/net/protocol';
import { FIXED_DT } from '../../src/replay/constants';
import { JumpDetector, emptySample, type ClientSample, type Drawn } from '../shared/measure';
import type { ToPage } from '../shared/messages';

type TruthMessage = Extract<ToPage, { t: 'truth' }>;
interface TruthAt {
  ships: Map<number, { x: number; y: number; epoch: number }>;
  ast: Map<number, { x: number; y: number }>;
}
/** Ticks of the server's truth kept, for the frames still to be drawn from them (10 s). */
const TRUTH_TICKS = 600;
/** Back within reach after an underrun: remote ships within this of the truth (px; interpolating 30 snapshots a second against a 60 Hz truth is itself up to ~16 px off a boosting ship), asteroids within 8 px. */
const RECOVERED_SHIP_PX = 24;
const RECOVERED_ASTEROID_PX = 8;
/** A recovery not seen by then is reported as this long (ms). */
const RECOVERY_LIMIT_MS = 5000;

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
  /** The server's truth by tick (src/net/client/interpolation.ts is measured against it), and the round it is from. */
  private readonly truth = new Map<number, TruthMessage>();
  private truthRound = -1;
  /** When the current underrun began, and when the last one ended and recovery is still awaited. */
  private underrunSince: number | null = null;
  private recoverySince: number | null = null;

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
      this.endUnderrun();
      return;
    }
    if (frame.round !== this.round) {
      this.round = frame.round;
      this.jumps.reset();
      this.endUnderrun();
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
    const info = this.online.interpolator.info;
    for (const jump of this.jumps.update(this.entities(frame, ticks, info), moved / 1000)) {
      const list =
        jump.key === `s${frame.myShip}` ? this.sample.ownJumpsPx : jump.key.startsWith('s') ? this.sample.remoteJumpsPx : jump.key.startsWith('h') ? this.sample.shotJumpsPx : this.sample.worldJumpsPx;
      list.push(jump.excess);
    }
    if (info) this.measureRemote(info);
    this.measureCombat(frame, newest);
  }

  /** Own projectiles by snapshot id (this round), and those this page has drawn touching another ship. */
  private readonly ownShotIds = new Set<number>();
  private readonly seenHitIds = new Set<number>();
  private combatRound = -1;

  /**
   * Combat (docs/multiplayer-combat.md): which of this player's projectiles the screen drew touching another ship. The frame draws
   * its own shots last, in the newest snapshot's order (onlineGame.ts frame), which gives each drawn one its id.
   */
  private measureCombat(frame: OnlineFrame, newest: NonNullable<OnlineGame['buffer']['newest']>): void {
    if (frame.myShip === null) return;
    if (frame.round !== this.combatRound) {
      this.combatRound = frame.round;
      this.ownShotIds.clear();
      this.seenHitIds.clear();
    }
    const own = newest.shots.filter((s) => s.owner === frame.myShip);
    const drawn = frame.world.shots.slice(frame.world.shots.length - own.length);
    if (own.length === 0 || drawn.some((d) => d.owner !== frame.myShip)) return;
    const targets = frame.ships.filter((s) => s.playerNumber !== frame.myShip && s.lives > 0 && (s.flags & SHIP_RESPAWNING) === 0);
    own.forEach((shot, i) => {
      const at = (drawn[i] as { position: { x: number; y: number } }).position;
      if (!this.ownShotIds.has(shot.id)) {
        this.ownShotIds.add(shot.id);
        this.sample.ownShots = (this.sample.ownShots ?? 0) + 1;
      }
      if (this.seenHitIds.has(shot.id)) return;
      if (targets.some((t) => Math.hypot(t.drawX - at.x, t.drawY - at.y) <= PLAYER_RADIUS + SHOT_RADIUS)) {
        this.seenHitIds.add(shot.id);
        this.sample.seenHits = (this.sample.seenHits ?? 0) + 1;
        (this.sample.seenHitIds ??= []).push(`${frame.round}:${shot.id}`);
      }
    });
    // Ids are never reused within a round; the sets only need what is still flying.
    if (this.ownShotIds.size > 2000) this.ownShotIds.clear();
    if (this.seenHitIds.size > 2000) this.seenHitIds.clear();
  }

  /** The server's truth for one tick, sent over the lab's own (unimpaired) channel. */
  addTruth(m: TruthMessage): void {
    if (m.round !== this.truthRound) {
      this.truth.clear();
      this.truthRound = m.round;
    }
    this.truth.set(m.tick, m);
    this.truth.delete(m.tick - TRUTH_TICKS);
  }

  /** Where everything was on the server at a fractional tick: between the two ticks around it. */
  private truthAt(tick: number): TruthAt | null {
    const base = Math.floor(tick);
    const a = this.truth.get(base);
    if (!a) return null;
    const f = tick - base;
    const b = f > 0 ? this.truth.get(base + 1) : a;
    if (!b) return null;
    const ships = new Map<number, { x: number; y: number; epoch: number }>();
    const later = new Map(b.ships.map((s) => [s[0], s]));
    for (const [n, x, y, epoch] of a.ships) {
      const s = later.get(n);
      if (s && s[3] === epoch) ships.set(n, { x: x + (s[1] - x) * f, y: y + (s[2] - y) * f, epoch });
    }
    const ast = new Map<number, { x: number; y: number }>();
    const laterAst = new Map(b.ast.map((r) => [r[0], r]));
    for (const [id, x, y] of a.ast) {
      const r = laterAst.get(id);
      if (r) ast.set(id, { x: x + (r[1] - x) * f, y: y + (r[2] - y) * f });
    }
    return { ships, ast };
  }

  /** The picture of the others is gone (a reconnect that lost the seat, the round's end): an underrun in progress ends with it. */
  private endUnderrun(): void {
    if (this.underrunSince !== null) this.sample.underrunMs.push(performance.now() - this.underrunSince);
    this.underrunSince = this.recoverySince = null;
  }

  /** Remote entities: the delay drawn at, underruns, and the drawn positions against the server's at the drawn tick. */
  private measureRemote(info: RemoteRenderInfo): void {
    const s = this.sample;
    const now = performance.now();
    s.drawnFrames++;
    s.renderDelayMs.push((info.delayTicks * 1000) / SERVER_TICK_RATE);
    if (info.holding) s.holdingFrames++;
    if (info.beyondTicks > 0) {
      s.underrunFrames++;
      this.underrunSince ??= now;
    } else if (this.underrunSince !== null) {
      s.underrunMs.push(now - this.underrunSince);
      this.underrunSince = null;
      this.recoverySince = now;
    }
    const truth = this.truthAt(info.renderTick);
    if (!truth || !info.entities) return;
    let recovered = info.beyondTicks === 0;
    for (const e of info.entities) {
      if (e.kind === 'ship') {
        const t = truth.ships.get(e.id);
        if (!t || t.epoch !== e.epoch) continue;
        const error = Math.hypot(e.x - t.x, e.y - t.y);
        s.remoteErrorPx.push(error);
        if (error > RECOVERED_SHIP_PX) recovered = false;
      } else if (e.kind === 'asteroid') {
        const t = truth.ast.get(e.id);
        if (!t) continue;
        const error = Math.hypot(e.x - t.x, e.y - t.y);
        s.worldErrorPx.push(error);
        if (error > RECOVERED_ASTEROID_PX) recovered = false;
      }
    }
    if (this.recoverySince !== null && (recovered || now - this.recoverySince >= RECOVERY_LIMIT_MS)) {
      s.recoveryMs.push(Math.min(RECOVERY_LIMIT_MS, now - this.recoverySince));
      this.recoverySince = null;
    }
  }

  private entities(frame: OnlineFrame, ticks: number, info: RemoteRenderInfo | null): Drawn[] {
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
    for (const e of info?.entities ?? []) if (e.kind === 'shot' && onScreen(e.x, e.y)) out.push({ key: `h${e.id}`, x: e.x, y: e.y });
    return out;
  }

  /** What has been measured since the last call. */
  take(): ClientSample {
    const taken = this.sample;
    const now = performance.now();
    // Whatever is still going counts too: an underrun that outlasts the step would otherwise never be reported.
    taken.underrunOpenMs = this.underrunSince === null ? 0 : now - this.underrunSince;
    taken.holdOpenMs = this.heldSince === null ? 0 : now - this.heldSince;
    this.sample = emptySample();
    this.sample.rttMs = taken.rttMs;
    return taken;
  }
}
