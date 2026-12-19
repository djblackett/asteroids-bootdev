/**
 * The two residual issues of the `catchup` input policy (docs/multiplayer-prediction.md, "Intentional differences"), measured:
 *
 * 1. Boost during catch-up. Boost is a window of world time; a ship catching up plays two commands a tick, so commands from before
 *    the window can be flown inside it, boosted. How much further does a ship get per boost, by natural hiccups and by a lag switch
 *    timed to the boost press?
 * 2. Collisions skipped during catch-up. A catching-up ship is collision-tested once per tick, after its second command, so the
 *    position after its first command is never tested. How often did that position touch something the end of the tick did not,
 *    in the offline lab's scenarios (bots, real server, real clients)?
 *
 *   npm run lab:residual                      both, seeds 1-5
 *   npm run lab:residual -- --seeds 1-10
 *
 * Deterministic: the same build and seeds give the same tables. docs/multiplayer-combat.md has the results.
 */
import { BOOST_SPEED_MULTIPLIER, PLAYER_RADIUS, PLAYER_SPEED } from '../../src/core/constants';
import { GameSim } from '../../src/core/game';
import { NO_INPUT, type PlayerInput, type PlayerState } from '../../src/core/player';
import { seededRng } from '../../src/core/rng';
import { PROTOCOL_VERSION, encodeInput, type ServerMessage } from '../../src/net/protocol';
import { GameServer, type Session } from '../../src/net/server/gameServer';
import type { Room } from '../../src/net/server/room';
import { runSim } from './netsim';
import { SIM_SCENARIOS } from './scenarios';

const TICK = 1 / 60;
const STEP = PLAYER_SPEED * TICK;
const BOOST_EXTRA = (BOOST_SPEED_MULTIPLIER - 1) * STEP;

// --- a client wired straight into the server -------------------------------------------------------------------------------------

class Direct {
  readonly session: Session;
  readonly received: ServerMessage[] = [];
  constructor(server: GameServer) {
    const session = server.connect({ send: (text) => this.received.push(JSON.parse(text) as ServerMessage), close: () => undefined }, 'residual');
    if (!session) throw new Error('refused');
    this.session = session;
  }
  send(m: object): void {
    this.session.receive(JSON.stringify(m));
  }
}

function soloRound(seed: number): { server: GameServer; room: Room; client: Direct; ship: () => PlayerState } {
  const server = new GameServer({ seed, inputPolicy: 'catchup', timing: { countdownTicks: 3, resultsTicks: 30, disconnectGraceTicks: 120 } });
  const client = new Direct(server);
  client.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Res' });
  client.send({ t: 'create', mode: 'coop', public: false });
  client.send({ t: 'start' });
  const room = [...server.rooms.values()][0] as Room;
  for (let i = 0; i < 10 && room.phase !== 'playing'; i++) server.tick();
  const sim = room.sim as GameSim;
  const quiet = (): void => {
    sim.asteroids.length = 0;
    sim.ufos.length = 0;
    sim.ufoShots.length = 0;
    sim.powerups.length = 0;
    sim.spawner.spawnTimer = -1e9;
    sim.ufoSpawner.enabled = false;
    sim.startCooldown = 0;
  };
  quiet();
  const member = room.members[0];
  return { server, room, client, ship: () => sim.playerByNumber(member?.ship ?? -1) as PlayerState };
}

// --- 1. boost --------------------------------------------------------------------------------------------------------------------

/** Whether tick `t`'s commands go out on tick `t`; false keeps them back until the next tick that sends. */
type Schedule = (t: number) => boolean;

/** Wi-Fi-like upload hiccups: one every `meanGap` seconds on average (exponential), each 0.1 to 0.45 s. */
function hiccups(seed: number, meanGap = 4): Schedule {
  const rng = seededRng(seed);
  const held = new Set<number>();
  let t = Math.floor(-Math.log(1 - rng()) * meanGap * 60);
  while (t < 200_000) {
    const length = Math.round((0.1 + rng() * 0.35) * 60);
    for (let i = 0; i < length; i++) held.add(t + i);
    t += length + Math.floor(-Math.log(1 - rng()) * meanGap * 60);
  }
  return (tick) => !held.has(tick);
}

/** The adversary: holds the `hold` ticks starting at each boost press (every `period` ticks from `first`), then sends them together. */
const lagSwitchAtPress =
  (hold: number, period: number, first: number): Schedule =>
  (t) =>
    !(t >= first && (t - first) % period < hold);

interface BoostTally {
  boosts: number;
  /** Commands the server played, and the path they flew (px). */
  played: number;
  path: number;
  /** Boosted steps beyond one a tick of the boost window: (path - steps) / extra per boosted step, minus the on-time count. */
  boostedSteps: number;
}

function flyBoosting(schedule: Schedule, ticks: number, boostEvery: number, firstBoost: number): BoostTally {
  const { server, room, client, ship } = soloRound(1);
  const member = room.members[0];
  if (!member) throw new Error('no member');
  // Long, gentle circles: no wall in reach, so every command's step is its full length.
  const intent = (t: number): PlayerInput => ({ ...NO_INPUT, move: 1, rotate: 0.15, boost: t >= firstBoost && (t - firstBoost) % boostEvery === 0 });
  let kept: unknown[] = [];
  let keptFrom = 0;
  let seq = 0;
  let last = { ...ship().position };
  let path = 0;
  let boosts = 0;
  let cooldown = 0;
  const ackBefore = member.ack;
  for (let t = 0; t < ticks + 60; t++) {
    if (t < ticks) {
      if (kept.length === 0) keptFrom = seq;
      kept.push(encodeInput(intent(t)));
      seq++;
      if (schedule(t) || t === ticks - 1) {
        for (let i = 0; i < kept.length; i += 8) client.send({ t: 'in', s: keptFrom + i, c: kept.slice(i, i + 8) });
        kept = [];
      }
    }
    // Keep the ship mid-field: the circle's radius is ~1900 px, so recentre it without counting the move.
    server.tick();
    const p = ship();
    if (p.boost.cooldown > cooldown + 1e-9) boosts++;
    cooldown = p.boost.cooldown;
    path += Math.hypot(p.position.x - last.x, p.position.y - last.y);
    p.position = { x: 640, y: 360 };
    last = { x: 640, y: 360 };
  }
  const played = member.ack - ackBefore;
  return { boosts, played, path, boostedSteps: (path - played * STEP) / BOOST_EXTRA };
}

function boostReport(seeds: number[]): string[] {
  const ticks = 60 * 120;
  const every = 8 * 60 + 6; // just past the boost cooldown, so every press starts a boost
  const honest = flyBoosting(() => true, ticks, every, 120);
  const lines = [
    '## 1. Boost during catch-up',
    '',
    `Two minutes of flight, a boost press every ${(every / 60).toFixed(1)} s (each one starts a boost). "Boosted steps per boost" counts commands flown at boost speed: on time it is the boost's ${honest.boostedSteps / Math.max(1, honest.boosts)} ticks. "Extra px per boost" is the distance beyond the on-time flight of the same commands.`,
    '',
    '| delivery | boosts | commands played | boosted steps per boost | extra px per boost | worst boost: extra px |',
    '|---|---:|---:|---:|---:|---:|',
  ];
  const row = (name: string, t: BoostTally, worst: number): void => {
    const perBoost = t.boostedSteps / Math.max(1, t.boosts);
    const extra = (perBoost - honest.boostedSteps / Math.max(1, honest.boosts)) * BOOST_EXTRA;
    lines.push(`| ${name} | ${Number.isInteger(t.boosts) ? t.boosts : t.boosts.toFixed(1)} | ${t.played} | ${perBoost.toFixed(1)} | ${extra.toFixed(1)} | ${worst.toFixed(0)} |`);
  };
  row('on time', honest, 0);
  // Natural hiccups: the per-boost extra of each seed, and the largest single boost's (measured boost by boost).
  for (const gap of [4, 1.5]) {
    const runs = seeds.map((s) => ({ t: flyBoosting(hiccups(s * 101, gap), ticks, every, 120), worst: worstBoost(hiccups(s * 101, gap), ticks, every) }));
    const sum = (f: (t: BoostTally) => number): number => runs.reduce((a, r) => a + f(r.t), 0) / runs.length;
    row(
      `upload hiccups 0.1-0.45 s, one every ${gap} s (seeds ${seeds[0]}-${seeds[seeds.length - 1]}, mean)`,
      { boosts: sum((t) => t.boosts), played: Math.round(sum((t) => t.played)), path: sum((t) => t.path), boostedSteps: sum((t) => t.boostedSteps) },
      Math.max(...runs.map((r) => r.worst)),
    );
  }
  for (const hold of [12, 18, 24]) {
    const s = lagSwitchAtPress(hold, every, 120);
    row(`lag switch: hold ${hold} ticks from each boost press`, flyBoosting(s, ticks, every, 120), worstBoost(s, ticks, every));
  }
  return lines;
}

/** The largest extra distance of any single boost, against the same boost on time (flown boost by boost). */
function worstBoost(schedule: Schedule, ticks: number, every: number): number {
  let worst = 0;
  for (let first = 120; first + every < ticks; first += every) {
    const window = (t: number): boolean => (t < first - 60 || t > first + every - 60 ? true : schedule(t));
    const one = flyBoosting(window, first + every, every * 1000, first);
    const ref = flyBoosting(() => true, first + every, every * 1000, first);
    worst = Math.max(worst, (one.boostedSteps - ref.boostedSteps) * BOOST_EXTRA);
  }
  return worst;
}

// --- 2. skipped collisions -------------------------------------------------------------------------------------------------------

interface SkipCount {
  catchupTicks: number;
  /** The position after the first command of a catch-up pair touched something the end of the tick did not. */
  skipped: Record<'asteroid' | 'ufo' | 'ufoShot' | 'shipShot' | 'powerup', number>;
}

type Hazard = { position: { x: number; y: number }; radius: number; kind: keyof SkipCount['skipped']; owner?: number };

/**
 * Wraps the simulation's catch-up pass (the private `updatePlayers(dt, inputs, only = true)`) to record where each catching-up ship
 * was after its first command, and what was around it then; then checks, after the tick's collisions, which of those contacts
 * the end of the tick did not have. Measurement only: nothing the simulation does changes.
 */
function instrumentSkips(count: SkipCount): () => void {
  const proto = GameSim.prototype as unknown as {
    updatePlayers: (this: GameSim, dt: number, inputs: ReadonlyArray<PlayerInput | null | undefined>, only?: boolean) => void;
    processCollisions: (this: GameSim, dt: number) => void;
  };
  const originalUpdate = proto.updatePlayers;
  const originalCollide = proto.processCollisions;
  let pending: Array<{ ship: PlayerState; at: { x: number; y: number }; near: Hazard[] }> = [];
  proto.updatePlayers = function (dt, inputs, only = false) {
    originalUpdate.call(this, dt, inputs, only);
    if (!only) return;
    const hazards: Hazard[] = [
      ...this.asteroids.filter((a) => a.alive && !a.dying).map((a) => ({ position: { ...a.position }, radius: a.radius, kind: 'asteroid' as const })),
      ...this.ufos.filter((u) => u.alive).map((u) => ({ position: { ...u.position }, radius: u.radius, kind: 'ufo' as const })),
      ...this.ufoShots.filter((s) => s.alive).map((s) => ({ position: { ...s.position }, radius: s.radius, kind: 'ufoShot' as const })),
      ...this.powerups.filter((p) => p.alive).map((p) => ({ position: { ...p.position }, radius: p.radius, kind: 'powerup' as const })),
      ...(this.config.friendlyFire ? this.shots.filter((s) => s.alive).map((s) => ({ position: { ...s.position }, radius: s.radius, kind: 'shipShot' as const, owner: s.owner })) : []),
    ];
    this.players.forEach((ship, i) => {
      if (!inputs[i] || ship.lives <= 0) return;
      count.catchupTicks++;
      const at = { ...ship.position };
      const near = hazards.filter((h) => h.owner !== ship.playerNumber && Math.hypot(h.position.x - at.x, h.position.y - at.y) <= h.radius + PLAYER_RADIUS);
      pending.push({ ship, at, near });
    });
  };
  proto.processCollisions = function (dt) {
    // Before the collisions resolve anything: does the end of the tick touch the same things?
    const live = [...this.asteroids, ...this.ufos, ...this.ufoShots, ...this.powerups, ...this.shots];
    for (const { ship, near } of pending) {
      for (const h of near) {
        // The same object is matched by kind and proximity: it moved at most one tick (UFO shots 6 px, shots 8 px).
        const now = live.find((o) => o.alive && o.radius === h.radius && Math.hypot(o.position.x - h.position.x, o.position.y - h.position.y) < 12);
        const touching = now && Math.hypot(now.position.x - ship.position.x, now.position.y - ship.position.y) <= now.radius + PLAYER_RADIUS;
        if (!touching) count.skipped[h.kind]++;
      }
    }
    pending = [];
    originalCollide.call(this, dt);
  };
  return () => {
    proto.updatePlayers = originalUpdate;
    proto.processCollisions = originalCollide;
  };
}

function skipReport(seeds: number[]): string[] {
  const lines = [
    '## 2. Collisions skipped during catch-up',
    '',
    'The offline lab\'s scenarios (four bot-flown clients, real server), seeds as given. A catch-up tick is one in which a ship plays two commands; a skipped contact is a ship, after the first command of a pair, touching something it did not touch at the end of the tick (so the server never saw the contact). Per measured minute of play, all four players together.',
    '',
    '| scenario | catch-up ticks /min | skipped: asteroid | UFO | UFO shot | ship shot (versus) | power-up | skipped per 1000 catch-up ticks |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const name of ['healthy', 'jitter', 'bad-up', 'up-hiccups', 'up-stalls', 'combat']) {
    const scenario = SIM_SCENARIOS.find((s) => s.name === name);
    if (!scenario) continue;
    const count: SkipCount = { catchupTicks: 0, skipped: { asteroid: 0, ufo: 0, ufoShot: 0, shipShot: 0, powerup: 0 } };
    const restore = instrumentSkips(count);
    let minutes = 0;
    try {
      for (const seed of seeds) {
        const r = runSim(scenario, { strategy: 'bounded', inputPolicy: 'catchup', seed, interpolation: 'fixed' });
        minutes += r.measuredSeconds / 60;
      }
    } finally {
      restore();
    }
    // The instrument counts the warm-up too; scale by the whole run's length.
    const total = minutes + (seeds.length * (scenario.warmupSeconds ?? 6)) / 60;
    const per = (n: number): string => (n / total).toFixed(2);
    const skipped = Object.values(count.skipped).reduce((a, b) => a + b, 0);
    lines.push(
      `| ${name} | ${per(count.catchupTicks)} | ${per(count.skipped.asteroid)} | ${per(count.skipped.ufo)} | ${per(count.skipped.ufoShot)} | ${per(count.skipped.shipShot)} | ${per(count.skipped.powerup)} | ${count.catchupTicks ? ((1000 * skipped) / count.catchupTicks).toFixed(1) : '0'} |`,
    );
  }
  return lines;
}

/**
 * Geometry: of the encounters in which a body's path crosses a ship's contact circle (offsets uniform across it), the share whose
 * contact a sampling of one test every `step` px of relative motion misses. Analytic (chord against step), not simulated.
 */
export function missedShare(contactRadius: number, step: number): number {
  const n = 100_000;
  let missed = 0;
  for (let i = 0; i < n; i++) {
    const b = ((i + 0.5) / n) * contactRadius;
    const chord = 2 * Math.sqrt(contactRadius * contactRadius - b * b);
    missed += Math.max(0, 1 - chord / step);
  }
  return missed / n;
}

function geometryReport(): string[] {
  const shot = PLAYER_RADIUS + 5; // a ship and a ship's shot
  const ufoShot = PLAYER_RADIUS + 6;
  const lines = [
    '## 3. Geometry: how many crossings a once-a-tick test misses',
    '',
    'A shot and a ship approaching head-on, the shot crossing the ship\'s contact circle at a random offset. The figure is the share of crossings that fall wholly between two tests.',
    '',
    '| ship moves per test | ship shot (25 px contact) | UFO shot (26 px contact) |',
    '|---|---:|---:|',
  ];
  const cases: Array<[string, number]> = [
    ['one command (5 px), on time', STEP],
    ['one boosted command (12.5 px), on time', STEP * BOOST_SPEED_MULTIPLIER],
    ['two commands (10 px), catching up', 2 * STEP],
    ['two boosted commands (25 px), catching up', 2 * STEP * BOOST_SPEED_MULTIPLIER],
  ];
  for (const [name, ship] of cases) {
    lines.push(`| ${name} | ${(100 * missedShare(shot, ship + 500 / 60)).toFixed(2)} % | ${(100 * missedShare(ufoShot, ship + 350 / 60)).toFixed(2)} % |`);
  }
  return lines;
}

// --- command line ----------------------------------------------------------------------------------------------------------------

const args = process.argv.slice(2);
const at = args.indexOf('--seeds');
const seedText = at >= 0 ? (args[at + 1] ?? '1-5') : '1-5';
const range = /^(\d+)-(\d+)$/.exec(seedText);
const seeds = range ? Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => Number(range[1]) + i) : seedText.split(',').map(Number);
const only = args.find((a) => a === 'boost' || a === 'skips' || a === 'geometry');
const out: string[] = ['# Catch-up residuals', ''];
if (!only || only === 'boost') out.push(...boostReport(seeds), '');
if (!only || only === 'skips') out.push(...skipReport(seeds), '');
if (!only || only === 'geometry') out.push(...geometryReport(), '');
console.log(out.join('\n'));
