/**
 * The combat laboratory's engine: the real server (`GameServer`, `Room`, `GameSim`) and two real clients (`OnlineGame`, with their
 * prediction and interpolation), joined by the offline lab's scripted links on one simulated clock, in an empty versus arena. The
 * pilots are given, not built in: scripted ones (`controlled` trials, every shot's authoritative outcome known) or bots that steer by
 * what their own screen shows (`duels`, closed loop).
 *
 * Every shot is followed three ways: on the shooter's screen (did the drawn shot touch the drawn target?), on the server (did it
 * hit?), and on the target's screen (did the drawn shot touch the drawn ship?). docs/multiplayer-combat.md has the results.
 */
import { PLAYER_LIVES, PLAYER_RADIUS, SHOT_RADIUS } from '../../src/core/constants';
import type { GameSim, SimEvent } from '../../src/core/game';
import { distanceToBeam } from '../../src/core/laser';
import { NO_INPUT, type PlayerInput, type PlayerState } from '../../src/core/player';
import { seededRng } from '../../src/core/rng';
import type { NetConnection } from '../../src/net/client/connection';
import { OnlineGame, type OnlineFrame } from '../../src/net/client/onlineGame';
import { PROTOCOL_VERSION, SHIP_RESPAWNING, type ClientMessage, type ServerMessage } from '../../src/net/protocol';
import { GameServer, type ServerOptionsInput, type Session } from '../../src/net/server/gameServer';
import type { Room } from '../../src/net/server/room';
import { Link, type LinkSpec } from './netsim';

export const TICK_MS = 1000 / 60;
/** A shot touches a ship at this distance between centres. */
export const SHOT_CONTACT = PLAYER_RADIUS + SHOT_RADIUS;

/** One player's connection: each direction, and stalls of its upload or download (ms of simulated time, from the start). */
export interface PlayerLink {
  up: LinkSpec;
  down: LinkSpec;
  stalls?: Array<{ from: number; to: number; dirs: Array<'up' | 'down'> }>;
}

export interface DuelSetup {
  seed: number;
  links: [PlayerLink, PlayerLink];
  /** Passed to the server (lag compensation, input policy). */
  server?: ServerOptionsInput;
  interpolation?: string;
}

/** What a pilot is given each tick: its own client, the frame it last drew, and the lab's clock. */
export interface PilotView {
  index: 0 | 1;
  online: OnlineGame;
  frame: OnlineFrame | null;
  now: number;
}

export type Pilot = (view: PilotView) => PlayerInput;

/** A shot or beam as each party saw it. */
export interface ShotRecord {
  kind: 'shot' | 'laser';
  owner: 0 | 1;
  /** Lab time it was fired (the first server tick it existed), and the server ticks between the fire command's sampling and that tick. */
  firedAt: number;
  /** Server tick of birth, and the render tick the shooter's screen showed when it pressed (the frame it aimed by). */
  bornTick: number;
  aimRenderTick: number | null;
  /** Server: hit the other ship; closest approach between centres (shots) or ship to beam (lasers), px. */
  serverHit: boolean;
  serverClosest: number;
  /** The shooter's screen: the drawn shot touched the drawn target (or, for a beam, the drawn beam did); closest drawn approach. */
  shooterSaw: boolean;
  shooterClosest: number;
  /** The target's screen: the drawn shot touched its own drawn ship. */
  targetSaw: boolean;
  targetClosest: number;
  /** Lasers: at the press, the beam from the drawn nose along the drawn heading passed within a ship's radius of the drawn target. */
  aimedHit?: boolean;
  /** Ticks the server judged the target in the past when it hit (lag compensation; 0 without), and how far that was from where the target then was (px). */
  rewindTicks: number;
  rewoundPx: number;
  done: boolean;
}

interface Client {
  index: 0 | 1;
  up: Link;
  down: Link;
  session: Session;
  online: OnlineGame;
  listeners: Set<(m: ServerMessage) => void>;
  nextFrameAt: number;
  lastFrameAt: number;
  frame: OnlineFrame | null;
  /** The render tick of the frame the pilot read when it made the current command. */
  lastRenderTick: number | null;
}

/** A running duel. Call `run(untilMs)` repeatedly; between calls the caller may move ships (`place`) or read records. */
export class Duel {
  now = 0;
  readonly server: GameServer;
  readonly clients: Client[];
  room: Room | null = null;
  readonly shots: ShotRecord[] = [];
  /** Every event the server's simulation produced, with its tick. */
  readonly events: Array<{ tick: number; e: SimEvent }> = [];
  /** Hits: [shooter index] -> count by source. */
  pilots: [Pilot, Pilot] = [() => NO_INPUT, () => NO_INPUT];
  /** Called after every server tick, with the room's simulation. */
  onTick: ((sim: GameSim, duel: Duel) => void) | null = null;

  private nextTick = TICK_MS;
  private readonly timers: Array<{ at: number; fn: () => void }> = [];
  private readonly live = new Map<object, ShotRecord>();
  private readonly pressRender: Array<number | null> = [null, null];

  constructor(readonly setup: DuelSetup) {
    this.server = new GameServer({
      seed: setup.seed,
      clock: () => this.now,
      timing: { countdownTicks: 30, resultsTicks: 60, disconnectGraceTicks: 60 * 60 },
      inputPolicy: 'catchup',
      ...setup.server,
    });
    const stalls = (i: number, dir: 'up' | 'down'): Array<[number, number]> =>
      (setup.links[i]?.stalls ?? []).filter((s) => s.dirs.includes(dir)).map((s) => [s.from, s.to]);
    this.clients = ([0, 1] as const).map((index): Client => {
      const link = setup.links[index] as PlayerLink;
      const up = new Link(link.up, stalls(index, 'up'), seededRng(setup.seed * 31 + index * 2 + 1));
      const down = new Link(link.down, stalls(index, 'down'), seededRng(setup.seed * 31 + index * 2 + 2));
      const listeners = new Set<(m: ServerMessage) => void>();
      const session = this.server.connect({ send: (text) => down.send(this.now, text), close: () => undefined }, `duel${index}`);
      if (!session) throw new Error('server refused');
      const conn = {
        state: 'open',
        rttMs: null,
        closeReason: null,
        snapshotAcks: true,
        on: (fn: (m: ServerMessage) => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        onState: () => () => undefined,
        send: (m: ClientMessage) => {
          up.send(this.now, JSON.stringify(m));
          return true;
        },
      };
      const online = new OnlineGame(conn as unknown as NetConnection, { now: () => this.now, ...(setup.interpolation ? { interpolation: setup.interpolation } : {}) });
      conn.send({ t: 'hello', v: PROTOCOL_VERSION, name: `Duel${index + 1}` });
      return { index, up, down, session, online, listeners, nextFrameAt: 4 + index * 7.3, lastFrameAt: 0, frame: null, lastRenderTick: null };
    });
  }

  /** The server's ship of player `i`. */
  ship(i: 0 | 1): PlayerState | null {
    const room = this.room;
    const member = room?.members.find((m) => m.id === this.clients[i]?.session.id);
    return room?.sim && member?.ship != null ? (room.sim.playerByNumber(member.ship) ?? null) : null;
  }

  get playing(): boolean {
    return this.room?.phase === 'playing' && this.clients.every((c) => c.online.driving);
  }

  /** Puts both ships somewhere (a respawn: the clients draw it at once), clears the field, and gives each a short protection. */
  place(spots: [{ x: number; y: number; rotation: number }, { x: number; y: number; rotation: number }], boostReady = false): void {
    const sim = this.room?.sim;
    if (!sim) return;
    sim.shots.length = 0;
    sim.lasers.length = 0;
    ([0, 1] as const).forEach((i) => {
      const p = this.ship(i);
      const at = spots[i];
      if (!p || !at) return;
      p.position = { x: at.x, y: at.y };
      p.rotation = at.rotation;
      p.velocity = { x: 0, y: 0 };
      p.isRespawning = true;
      // Long enough for a snapshot to show it (so the clients take it as a respawn), short enough to be over before anything fires.
      p.respawnTimer = 0.1;
      p.boost.active = false;
      p.boost.timer = 0;
      if (p.boost.travel !== undefined) p.boost.travel = 0;
      if (boostReady) p.boost.cooldown = 0;
      p.laser.cooldown = 0;
      p.laser.shotsRemaining = 15;
      p.shootTimer = 0;
    });
    for (const r of this.live.values()) r.done = true;
    this.live.clear();
  }

  run(untilMs: number): void {
    while (this.now < untilMs) {
      let at = this.nextTick;
      for (const c of this.clients) at = Math.min(at, c.nextFrameAt, c.up.nextAt, c.down.nextAt);
      this.now = at;
      for (const c of this.clients) {
        for (const text of c.down.take(this.now)) {
          const m = JSON.parse(text) as ServerMessage;
          for (const fn of [...c.listeners]) fn(m);
        }
        for (const text of c.up.take(this.now)) c.session.receive(text);
      }
      if (this.now >= this.nextTick) {
        this.nextTick += TICK_MS;
        this.serverTick();
      }
      for (const c of this.clients) {
        if (c.nextFrameAt > this.now) continue;
        c.nextFrameAt += 1000 / 60;
        const dt = (this.now - (c.lastFrameAt || this.now)) / 1000;
        c.lastFrameAt = this.now;
        const pilot = this.pilots[c.index];
        c.online.update(dt, () => {
          const input = c.online.driving ? pilot({ index: c.index, online: c.online, frame: c.frame, now: this.now }) : NO_INPUT;
          if (input.shoot || input.laser) this.pressRender[c.index] = c.lastRenderTick;
          return input;
        });
        c.frame = c.online.room && (c.online.room.phase === 'playing' || c.online.room.phase === 'results') ? c.online.frame() : null;
        c.lastRenderTick = c.frame ? c.online.renderTick() : null;
        this.lobby(c);
        if (c.frame) this.watch(c);
      }
    }
  }

  private lobby(c: Client): void {
    const online = c.online;
    const flags = c as unknown as { asked?: boolean; begun?: boolean };
    if (!online.room) {
      if (c.index === 0 && !flags.asked) {
        flags.asked = true;
        online.create('versus', false);
      } else if (c.index === 1 && !flags.asked) {
        const code = this.clients[0]?.online.room?.code;
        if (code) {
          flags.asked = true;
          online.join(code);
        }
      }
    } else if (online.isHost && online.room.phase === 'lobby' && online.room.members.length >= 2 && !flags.begun) {
      flags.begun = true;
      online.start();
    }
  }

  private serverTick(): void {
    // The room hands its events to the snapshots and forgets them; the lab takes them straight from the simulation's step.
    const current = this.room?.sim;
    if (current && !this.tapped.has(current)) {
      this.tapped.add(current);
      const step = current.stepAll.bind(current);
      current.stepAll = (...a: Parameters<GameSim['stepAll']>) => {
        const events = step(...a);
        this.stepEvents.push(...events);
        return events;
      };
    }
    this.server.tick();
    this.room = this.room ?? [...this.server.rooms.values()][0] ?? null;
    const room = this.room;
    const sim = room?.sim;
    if (!room || !sim || room.phase !== 'playing') return;
    // An empty arena: nothing but the two ships and what they fire.
    sim.asteroids.length = 0;
    sim.ufos.length = 0;
    sim.ufoShots.length = 0;
    sim.powerups.length = 0;
    sim.spawner.spawnTimer = -1e9;
    sim.ufoSpawner.enabled = false;
    sim.startCooldown = 0;
    const tick = room.tickCount;
    const fresh = this.stepEvents.splice(0);
    for (const e of fresh) this.events.push({ tick, e });
    const ships = [this.ship(0), this.ship(1)];
    // New shots and beams, by object identity.
    const born = (owner: 0 | 1, kind: 'shot' | 'laser', obj: object): void => {
      if (this.live.has(obj) || this.dead.has(obj)) return;
      const record: ShotRecord = {
        kind,
        owner,
        firedAt: this.now,
        bornTick: tick,
        aimRenderTick: this.pressRender[owner] ?? null,
        serverHit: false,
        serverClosest: Infinity,
        shooterSaw: false,
        shooterClosest: Infinity,
        targetSaw: false,
        targetClosest: Infinity,
        rewindTicks: 0,
        rewoundPx: 0,
        done: false,
      };
      if (kind === 'laser') record.aimedHit = this.aimedLaser[owner] ?? false;
      this.live.set(obj, record);
      this.shots.push(record);
    };
    for (const s of sim.shots) {
      const owner = ships.findIndex((p) => p?.playerNumber === s.owner);
      if (owner < 0 || this.live.has(s) || this.dead.has(s)) continue;
      born(owner as 0 | 1, 'shot', s);
      const r = this.live.get(s);
      if (r) this.notePath(r, s.position.x, s.position.y, s.velocity.x, s.velocity.y);
    }
    for (const l of sim.lasers) {
      const owner = ships.findIndex((p) => p?.playerNumber === l.owner);
      if (owner >= 0) born(owner as 0 | 1, 'laser', l);
    }
    const hitsBy = (owner: 0 | 1, source: string): boolean =>
      fresh.some((e) => e.type === 'player_hit' && e.source === source && e.by === ships[owner]?.playerNumber);
    for (const [obj, r] of this.live) {
      const victim = ships[1 - r.owner];
      if (r.kind === 'shot') {
        const s = obj as { position: { x: number; y: number }; alive: boolean };
        if (victim) r.serverClosest = Math.min(r.serverClosest, Math.hypot(s.position.x - victim.position.x, s.position.y - victim.position.y));
        if (!s.alive || !sim.shots.includes(s as never)) {
          r.serverHit = hitsBy(r.owner, 'friendly_shot');
          // The hit ship has already respawned elsewhere: the contact itself was the closest approach.
          if (r.serverHit) {
            r.serverClosest = Math.min(r.serverClosest, SHOT_CONTACT);
            this.noteRewind(r, 1 - r.owner, (obj as { rewind?: number }).rewind ?? 0);
          }
          this.finish(obj, r);
        }
      } else {
        const l = obj as { start: { x: number; y: number }; end: { x: number; y: number } };
        if (victim) r.serverClosest = Math.min(r.serverClosest, distanceToBeam(l, victim.position));
        if (hitsBy(r.owner, 'friendly_laser') && !r.serverHit) {
          r.serverHit = true;
          this.noteRewind(r, 1 - r.owner, (obj as { rewind?: number }).rewind ?? 0);
          r.serverClosest = Math.min(r.serverClosest, PLAYER_RADIUS);
        }
        if (!sim.lasers.includes(l as never)) this.finish(obj, r);
      }
    }
    this.history.push(ships.map((p) => (p ? { x: p.position.x, y: p.position.y } : null)));
    if (this.history.length > 120) this.history.shift();
    // Nobody is ever out: a hit costs a life, which is given back, so the round never ends.
    for (const p of ships) if (p && p.lives < PLAYER_LIVES) p.lives = PLAYER_LIVES;
    const due = this.timers.filter((t) => t.at <= this.now);
    for (const t of due) this.timers.splice(this.timers.indexOf(t), 1);
    for (const t of due) t.fn();
    this.onTick?.(sim, this);
  }

  /** Both ships' server positions after each recent tick (newest last; this tick's is added after the shot bookkeeping). */
  private readonly history: Array<Array<{ x: number; y: number } | null>> = [];

  private noteRewind(r: ShotRecord, victim: number, ticks: number): void {
    r.rewindTicks = ticks;
    if (ticks <= 0) return;
    const at = (age: number): { x: number; y: number } | null => this.history[this.history.length - age]?.[victim] ?? null;
    const now = at(1);
    const lo = Math.floor(ticks) + 1;
    const a = at(lo);
    const b = at(lo + 1);
    if (!now || !a || !b) return;
    const f = ticks - Math.floor(ticks);
    r.rewoundPx = Math.hypot(a.x + (b.x - a.x) * f - now.x, a.y + (b.y - a.y) * f - now.y);
  }

  private readonly tapped = new WeakSet<GameSim>();
  private readonly stepEvents: SimEvent[] = [];
  private readonly dead = new WeakSet<object>();
  /** Lasers: whether the press was a hit by the shooter's screen, set by the pilot (`aimed`). */
  readonly aimedLaser: Array<boolean | undefined> = [undefined, undefined];

  private finish(obj: object, r: ShotRecord): void {
    this.live.delete(obj);
    this.dead.add(obj);
    // The screens see it a little later: keep watching them for half a second.
    this.timers.push({ at: this.now + 500, fn: () => (r.done = true) });
  }

  /** What each screen shows of the live (or just finished) shots: own shots for the shooter, the other's for the target. */
  private watch(c: Client): void {
    const frame = c.frame;
    if (!frame) return;
    const myShip = frame.myShip;
    const me = frame.me;
    // A ship drawn with respawn protection cannot be hurt, and is drawn as such: a shot through it is not a hit anyone expects.
    const other = frame.ships.find((s) => s.playerNumber !== myShip && s.lives > 0 && (s.flags & SHIP_RESPAWNING) === 0);
    const protectedMe = me?.isRespawning ?? false;
    const pending = this.shots.filter((r) => !r.done && r.firedAt <= this.now);
    if (!pending.length) return;
    // Drawn shots are matched to records by snapshot id: the first id seen for an owner after a record's birth is that record's.
    for (const s of frame.world.shots) {
      const owner: 0 | 1 = s.owner === myShip ? c.index : ((1 - c.index) as 0 | 1);
      const record = this.matchDrawn(owner, s);
      if (!record) continue;
      if (owner === c.index && other) {
        const d = Math.hypot(s.position.x - other.drawX, s.position.y - other.drawY);
        record.shooterClosest = Math.min(record.shooterClosest, d);
        if (d <= SHOT_CONTACT) record.shooterSaw = true;
      } else if (owner !== c.index && me && !protectedMe) {
        const d = Math.hypot(s.position.x - me.position.x, s.position.y - me.position.y);
        record.targetClosest = Math.min(record.targetClosest, d);
        if (d <= SHOT_CONTACT) record.targetSaw = true;
      }
    }
    for (const l of frame.world.lasers) {
      const owner: 0 | 1 = l.owner === myShip ? c.index : ((1 - c.index) as 0 | 1);
      const record = pending.find((r) => r.kind === 'laser' && r.owner === owner);
      if (!record) continue;
      if (owner === c.index && other) {
        const d = distanceToBeam(l, { x: other.drawX, y: other.drawY });
        record.shooterClosest = Math.min(record.shooterClosest, d);
        if (d <= PLAYER_RADIUS) record.shooterSaw = true;
      } else if (owner !== c.index && me && !protectedMe) {
        const d = distanceToBeam(l, me.position);
        record.targetClosest = Math.min(record.targetClosest, d);
        if (d <= PLAYER_RADIUS) record.targetSaw = true;
      }
    }
  }

  /** The record a drawn shot belongs to: of that owner's pending shots, the one whose server path the drawn shot lies on. */
  private matchDrawn(owner: 0 | 1, s: { position: { x: number; y: number } }): ShotRecord | null {
    let best: ShotRecord | null = null;
    let bestOff = 30;
    for (const r of this.shots) {
      if (r.done || r.kind !== 'shot' || r.owner !== owner) continue;
      const path = this.paths.get(r);
      if (!path) continue;
      const dx = s.position.x - path.x;
      const dy = s.position.y - path.y;
      // Behind the muzzle by more than a few steps is not this shot (drawn positions can lag the birth point a little).
      if (dx * path.ux + dy * path.uy < -60) continue;
      const off = Math.abs(dx * path.uy - dy * path.ux);
      if (off < bestOff) {
        bestOff = off;
        best = r;
      }
    }
    return best;
  }

  /** Where each shot started and which way it flew (for matching drawn shots in duels). */
  private readonly paths = new Map<ShotRecord, { x: number; y: number; ux: number; uy: number }>();

  private notePath(r: ShotRecord, x: number, y: number, vx: number, vy: number): void {
    const v = Math.hypot(vx, vy) || 1;
    this.paths.set(r, { x, y, ux: vx / v, uy: vy / v });
  }
}
