// The canonical state walk of crates/hh-sim/src/digest.rs, over the TypeScript GameSim. Same fields, same order, same hashes.
// It reads private fields (TypeScript privacy is compile-time only); the research harness is the only code that does.
import type { GameSim } from '../../../src/core/game';
import type { Rng } from '../../../src/core/rng';

export interface Sink {
  word(name: string, w: number): void;
  enter(group: string, index: number): void;
  leave(): void;
  f(name: string, v: number): void;
}

const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);

export class Digest implements Sink {
  h1 = 0x811c9dc5;
  h2 = 0x9e3779b9;
  word(_name: string, w: number): void {
    this.h1 = Math.imul((this.h1 ^ w) >>> 0, 16777619) >>> 0;
    const x = (this.h2 ^ w) >>> 0;
    this.h2 = Math.imul(((x << 5) | (x >>> 27)) >>> 0, 0x85ebca6b) >>> 0;
  }
  enter(): void {}
  leave(): void {}
  f(name: string, v: number): void {
    F64[0] = v;
    const lo = U32[0]!;
    const hi = U32[1]!;
    this.word(name, lo);
    this.word(name, hi);
  }
  hex(): string {
    return this.h1.toString(16).padStart(8, '0') + this.h2.toString(16).padStart(8, '0');
  }
  /** As the WASM export returns it (h1 << 32 | h2). */
  big(): bigint {
    return (BigInt(this.h1) << 32n) | BigInt(this.h2);
  }
}

export class Dump implements Sink {
  lines: string[] = [];
  private path: string[] = [];
  word(name: string, w: number): void {
    this.lines.push(`${this.path.join('')}${name}=${w >>> 0}`);
  }
  enter(group: string, index: number): void {
    this.path.push(`${group}[${index}].`);
  }
  leave(): void {
    this.path.pop();
  }
  f(name: string, v: number): void {
    F64[0] = v;
    const hex = U32[1]!.toString(16).padStart(8, '0') + U32[0]!.toString(16).padStart(8, '0');
    this.lines.push(`${this.path.join('')}${name}=${hex}`);
  }
}

/** mulberry32 exactly as seededRng, with its state readable. */
export interface ObservableRng extends Rng {
  state(): number;
}
export function observableRng(seed: number): ObservableRng {
  let a = seed >>> 0;
  const rng = (() => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }) as ObservableRng;
  rng.state = () => a;
  return rng;
}

const ARCH = ['standard', 'armored', 'volatile'];
const SIZE = ['large', 'medium', 'small'];
const UFO = ['large', 'small'];
const POWER = ['rapid_fire', 'shield', 'multi_shot', 'slow_motion', 'chain_lightning', 'mega_power', 'revive'];
const REASON: Record<string, number> = { all_eliminated: 1, shared_lives_exhausted: 2, last_ship_standing: 3 };
const idx = (list: string[], v: string): number => {
  const i = list.indexOf(v);
  if (i < 0) throw new Error(`unknown ${v}`);
  return i;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export function walk(sim: GameSim, rng: ObservableRng, full: boolean, s: Sink): void {
  const g = sim as Any;
  const b = (n: string, v: boolean) => s.word(n, v ? 1 : 0);
  const u = (n: string, v: number) => s.word(n, v >>> 0);
  const opt = (n: string, v: number | null | undefined) => {
    b(n, v !== null && v !== undefined);
    s.f(n, v ?? 0);
  };
  const vec = (n: string, v: { x: number; y: number }) => {
    s.f(n, v.x);
    s.f(n, v.y);
  };
  u('rng', rng.state());
  b('over', sim.phase === 'gameOver');
  u('reason', sim.gameOverReason ? REASON[sim.gameOverReason]! : 0);
  s.f('time', sim.time);
  s.f('difficultyTimer', sim.difficultyTimer);
  u('difficultyLevel', sim.difficultyLevel);
  s.f('asteroidSpeedMultiplier', sim.asteroidSpeedMultiplier);
  s.f('asteroidSpawnRate', sim.asteroidSpawnRate);
  s.f('startCooldown', sim.startCooldown);
  b('slow.active', sim.slowMotion.active);
  s.f('slow.timer', sim.slowMotion.timer);
  u('combo.count', sim.combo.count);
  s.f('combo.timer', sim.combo.timer);
  u('combo.lastMilestone', sim.combo.lastMilestone);
  b('banner', !!sim.streakBanner);
  u('banner.kills', sim.streakBanner?.kills ?? 0);
  s.f('banner.timer', sim.streakBanner?.timer ?? 0);
  s.f('spawner.spawnTimer', sim.spawner.spawnTimer);
  s.f('spawner.gameplayTimer', sim.spawner.gameplayTimer);
  b('ufoSpawner.enabled', sim.ufoSpawner.enabled);
  s.f('ufoSpawner.nextSpawnTime', sim.ufoSpawner.nextSpawnTime);
  s.f('retryDelay', sim.retryDelay);
  u('players', sim.players.length);
  sim.players.forEach((p, i) => {
    s.enter('players', i);
    u('number', p.playerNumber);
    vec('position', p.position);
    vec('velocity', p.velocity);
    s.f('rotation', p.rotation);
    s.f('radius', p.radius);
    s.f('lives', p.lives);
    s.f('score', p.score);
    s.f('speedMultiplier', p.speedMultiplier);
    s.f('shootTimer', p.shootTimer);
    s.f('shootCooldown', p.shootCooldown);
    b('canShoot', p.canShoot);
    b('isRespawning', p.isRespawning);
    s.f('respawnTimer', p.respawnTimer);
    b('isMoving', p.isMoving);
    s.f('exhaustTimer', p.exhaustTimer);
    opt('travelHeading', p.travelHeading);
    for (const [na, nt, t] of [
      ['rapidFire.active', 'rapidFire.timer', p.rapidFire],
      ['multiShot.active', 'multiShot.timer', p.multiShot],
      ['chainLightning.active', 'chainLightning.timer', p.chainLightning],
      ['megaPower.active', 'megaPower.timer', p.megaPower],
    ] as const) {
      b(na, t.active);
      s.f(nt, t.timer);
    }
    b('shieldActive', p.shieldActive);
    b('boost.active', p.boost.active);
    s.f('boost.timer', p.boost.timer);
    s.f('boost.cooldown', p.boost.cooldown);
    b('boost.keyHeld', p.boost.keyHeld);
    opt('boost.travel', p.boost.travel);
    s.f('laser.shotsRemaining', p.laser.shotsRemaining);
    s.f('laser.cooldown', p.laser.cooldown);
    b('laser.keyHeld', p.laser.keyHeld);
    vec('motion', p.motion);
    s.leave();
  });
  const sparks: number[] = g.sparkTimers;
  u('sparkTimers', sparks.length);
  for (const t of sparks) s.f('sparkTimer', t);
  u('asteroids', sim.asteroids.length);
  sim.asteroids.forEach((a, i) => {
    s.enter('asteroids', i);
    vec('position', a.position);
    vec('velocity', a.velocity);
    s.f('radius', a.radius);
    u('archetype', idx(ARCH, a.archetype));
    u('size', idx(SIZE, a.sizeCategory));
    s.f('maxHitPoints', a.maxHitPoints);
    s.f('hitPoints', a.hitPoints);
    b('dying', a.dying);
    s.f('deathTimer', a.deathTimer);
    s.f('deathTimerReal', a.deathTimerReal);
    s.f('hitFlashTimer', a.hitFlashTimer);
    vec('shakeOffset', a.shakeOffset);
    b('alive', a.alive);
    s.leave();
  });
  u('shots', sim.shots.length);
  sim.shots.forEach((x, i) => {
    s.enter('shots', i);
    vec('position', x.position);
    vec('velocity', x.velocity);
    s.f('radius', x.radius);
    u('owner', x.owner);
    b('charged', !!x.charged);
    b('alive', x.alive);
    s.leave();
  });
  u('ufos', sim.ufos.length);
  sim.ufos.forEach((x, i) => {
    s.enter('ufos', i);
    u('type', idx(UFO, x.type));
    vec('position', x.position);
    vec('velocity', x.velocity);
    vec('targetVelocity', x.targetVelocity);
    s.f('radius', x.radius);
    s.f('speed', x.speed);
    s.f('shootCooldown', x.shootCooldown);
    s.f('accuracy', x.accuracy);
    s.f('movementTimer', x.movementTimer);
    s.f('directionChangeInterval', x.directionChangeInterval);
    s.f('shootTimer', x.shootTimer);
    s.f('blinkTimer', x.blinkTimer);
    b('blinkState', x.blinkState);
    b('alive', x.alive);
    u('contactGrace', x.contactGrace.length);
    for (let k = 0; k < x.contactGrace.length; k++) s.f('contactGrace[]', x.contactGrace[k] ?? 0);
    s.leave();
  });
  u('ufoShots', sim.ufoShots.length);
  sim.ufoShots.forEach((x, i) => {
    s.enter('ufoShots', i);
    vec('position', x.position);
    vec('velocity', x.velocity);
    s.f('radius', x.radius);
    b('alive', x.alive);
    s.leave();
  });
  u('powerups', sim.powerups.length);
  sim.powerups.forEach((x, i) => {
    s.enter('powerups', i);
    vec('position', x.position);
    vec('velocity', x.velocity);
    s.f('radius', x.radius);
    u('type', idx(POWER, x.type));
    s.f('lifetime', x.lifetime);
    b('alive', x.alive);
    s.leave();
  });
  u('lasers', sim.lasers.length);
  sim.lasers.forEach((l, i) => {
    s.enter('lasers', i);
    vec('start', l.start);
    vec('end', l.end);
    s.f('direction', l.direction);
    u('owner', l.owner);
    s.f('timer', l.timer);
    s.f('lifetime', l.lifetime);
    u('hit', l.hit.size);
    s.leave();
  });
  u('pickupFlashes', sim.pickupFlashes.length);
  for (const f of sim.pickupFlashes) {
    vec('pickupFlash.position', f.position);
    u('pickupFlash.type', idx(POWER, f.type));
    s.f('pickupFlash.age', f.age);
  }
  if (!full) return;
  s.f('screenShake', sim.screenShake);
  s.f('screenShakeCooldown', g.screenShakeCooldown);
  vec('camera', sim.starfield.cameraOffset);
  u('volatileFlashes', sim.volatileFlashes.length);
  for (const f of sim.volatileFlashes) {
    vec('volatileFlash.position', f.position);
    s.f('volatileFlash.radius', f.radius);
    u('volatileFlash.depth', f.depth);
    s.f('volatileFlash.age', f.age);
  }
  u('lightningFlashes', sim.lightningFlashes.length);
  for (const f of sim.lightningFlashes) {
    s.f('lightningFlash.age', f.age);
    u('lightningFlash.points', f.points.length);
    for (const p of f.points) vec('lightningFlash.point', p);
  }
  u('particleNext', g.particles.nextSlot);
  sim.particles.particles.forEach((p, i) => {
    if (!p.active) {
      b('p.active', false);
      return;
    }
    s.enter('particles', i);
    b('active', true);
    s.f('x', p.x);
    s.f('y', p.y);
    s.f('vx', p.vx);
    s.f('vy', p.vy);
    s.f('life', p.life);
    s.f('maxLife', p.maxLife);
    s.f('size', p.size);
    s.leave();
  });
  u('stars', sim.starfield.stars.length);
  for (const st of sim.starfield.stars) {
    s.f('star.x', st.x);
    s.f('star.y', st.y);
    s.f('star.size', st.size);
    s.f('star.brightness', st.brightness);
  }
}

export function digest(sim: GameSim, rng: ObservableRng, full: boolean): Digest {
  const d = new Digest();
  walk(sim, rng, full, d);
  return d;
}

export function dump(sim: GameSim, rng: ObservableRng, full: boolean): string[] {
  const d = new Dump();
  walk(sim, rng, full, d);
  return d.lines;
}
