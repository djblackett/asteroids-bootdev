/**
 * The combat laboratory (docs/multiplayer-combat.md): how far a player can hit what they see, and be hit by what they see, across
 * network conditions, prediction, interpolation, input arrival and projectile flight. Offline and deterministic, on the real server
 * and clients (duel.ts).
 *
 *   npm run lab:combat -- controlled                 scripted shooter and target, every outcome known; the condition grid
 *   npm run lab:combat -- duels                      two bots that aim and dodge by their own screens, asymmetric links
 *   options: --trials N (controlled, per cell; default 24)  --seconds S (duels; default 90)  --seeds 1-6
 *            --compensation none,rewind:150,...    server lag compensation variants (see src/net/server/compensation.ts)
 *            --conditions name,name  --paths name,name  --weapons shot,laser
 *
 * Results go to lab/results/<time>-combat/ (report.md, report.json).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LASER_BEAM_COOLDOWN, PLAYER_RADIUS, SCREEN_HEIGHT, SCREEN_WIDTH } from '../../src/core/constants';
import { getForwardVector } from '../../src/core/math';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { seededRng } from '../../src/core/rng';
import { parseCompensation } from '../../src/net/server/compensation';
import { headingTo, turnBy } from '../web/bot';
import { duellist, intercept, otherShip, Tracker } from '../web/duellist';
import { Duel, SHOT_CONTACT, TICK_MS, type Pilot, type PlayerLink, type ShotRecord } from './duel';
import type { LinkSpec } from './netsim';

// --- conditions ------------------------------------------------------------------------------------------------------------------

const L = (latencyMs: number, jitterMs = 0): LinkSpec => ({ latencyMs, jitterMs });
const sym = (link: LinkSpec): PlayerLink => ({ up: link, down: link });

export interface Condition {
  name: string;
  title: string;
  /** Shooter (or, in duels, player 1) and target (player 2). */
  links: [PlayerLink, PlayerLink];
}

/** Upload hiccups of the target: 0.15 to 0.4 s every ~1.3 s, from 1 s on (its ship waits, then catches up). */
function hiccupStalls(seed: number, untilMs: number): PlayerLink['stalls'] {
  const rng = seededRng(seed * 977 + 13);
  const out: NonNullable<PlayerLink['stalls']> = [];
  for (let t = 1000 + rng() * 800; t < untilMs; t += 900 + rng() * 800) {
    const length = 150 + rng() * 250;
    out.push({ from: t, to: t + length, dirs: ['up'] });
    t += length;
  }
  return out;
}

export const CONDITIONS: readonly Condition[] = [
  { name: 'lan', title: 'Both on a LAN (2 ms each way)', links: [sym(L(2)), sym(L(2))] },
  { name: 'broadband', title: 'Both broadband (20±3 ms each way)', links: [sym(L(20, 3)), sym(L(20, 3))] },
  { name: 'far', title: 'Both far (70±8 ms each way)', links: [sym(L(70, 8)), sym(L(70, 8))] },
  { name: 'shooter-far', title: 'Shooter far (70±8), target broadband (20±3)', links: [sym(L(70, 8)), sym(L(20, 3))] },
  { name: 'target-far', title: 'Shooter broadband (20±3), target far (70±8)', links: [sym(L(20, 3)), sym(L(70, 8))] },
  { name: 'shooter-distant', title: 'Shooter distant (130±15), target broadband', links: [sym(L(130, 15)), sym(L(20, 3))] },
  { name: 'target-distant', title: 'Shooter broadband, target distant (130±15)', links: [sym(L(20, 3)), sym(L(130, 15))] },
  { name: 'jitter', title: 'Both uneven (40±40 ms each way)', links: [sym(L(40, 40)), sym(L(40, 40))] },
  { name: 'target-hiccups', title: 'Broadband; target upload hiccups 0.15-0.4 s (catch-up)', links: [sym(L(20, 3)), sym(L(20, 3))] },
  { name: 'shooter-hiccups', title: 'Broadband; shooter upload hiccups 0.15-0.4 s (catch-up)', links: [sym(L(20, 3)), sym(L(20, 3))] },
];

// --- controlled trials -----------------------------------------------------------------------------------------------------------

type Path = 'still' | 'cross' | 'boost' | 'juke' | 'weave';
const PATHS: readonly Path[] = ['still', 'cross', 'boost', 'juke', 'weave'];

const SHOOTER_AT = { x: SCREEN_WIDTH / 2, y: SCREEN_HEIGHT - 70 };
const ROW_Y = SHOOTER_AT.y - 400;
const SETTLE_MS = 700;

interface TrialPlan {
  path: Path;
  weapon: 'shot' | 'laser';
  dir: 1 | -1;
  /** Lab times: when the target starts moving, and from when the shooter fires (once aimed). */
  motionAt: number;
  fireAt: number;
  jukeAt: number;
  weavePhase: number;
}

function targetPilot(plan: () => TrialPlan | null): Pilot {
  return ({ now }) => {
    const p = plan();
    if (!p || now < p.motionAt) return NO_INPUT;
    const t = (now - p.motionAt) / 1000;
    switch (p.path) {
      case 'still':
        return NO_INPUT;
      case 'cross':
        return { ...NO_INPUT, move: 1 };
      case 'boost':
        return { ...NO_INPUT, move: 1, boost: t < 0.05 };
      case 'juke':
        return { ...NO_INPUT, move: now < p.jukeAt ? 1 : -1 };
      case 'weave':
        return { ...NO_INPUT, move: Math.sin((2 * Math.PI * (t + p.weavePhase)) / 0.6) >= 0 ? 1 : -1 };
    }
  };
}

function shooterPilot(duel: Duel, plan: () => TrialPlan | null): Pilot {
  const tracker = new Tracker();
  let firedFor: TrialPlan | null = null;
  return ({ frame, now }) => {
    const p = plan();
    const me = frame?.me;
    const target = otherShip(frame);
    if (!p || !me || !target) return NO_INPUT;
    tracker.observe(now, target.x, target.y);
    if (now < p.motionAt) return { ...NO_INPUT, steer: { heading: 180, mode: 'point' } };
    const aimAt = p.weapon === 'shot' ? intercept(me.position, target, tracker.velocity) : target;
    const heading = headingTo(me.position, aimAt);
    const error = Math.abs(turnBy(heading, me.rotation));
    const input: PlayerInput = { ...NO_INPUT, steer: { heading, mode: 'point' } };
    // Fire once, when aimed (or a little after the planned moment regardless: a person does not wait forever).
    if (firedFor !== p && now >= p.fireAt && (error < 0.6 || now >= p.fireAt + 250)) {
      firedFor = p;
      if (p.weapon === 'shot') input.shoot = true;
      else {
        input.laser = true;
        const nose = getForwardVector(me.rotation);
        const tip = { x: me.position.x + nose.x * PLAYER_RADIUS, y: me.position.y + nose.y * PLAYER_RADIUS };
        // The beam's ray as the shooter's screen has it at the press: does it pass within a ship's radius of the drawn target?
        const along = (target.x - tip.x) * nose.x + (target.y - tip.y) * nose.y;
        const off = Math.abs((target.x - tip.x) * nose.y - (target.y - tip.y) * nose.x);
        duel.aimedLaser[0] = along > 0 && off <= PLAYER_RADIUS;
      }
    }
    return input;
  };
}

export interface TrialResult extends ShotRecord {
  condition: string;
  compensation: string;
  path: Path;
  weapon: 'shot' | 'laser';
  seed: number;
  /** The server tick the shot was born on, less the render tick the shooter aimed by (ticks): its view lag. */
  viewLagTicks: number | null;
}

export function runControlled(condition: Condition, compensation: string, paths: readonly Path[], weapons: ReadonlyArray<'shot' | 'laser'>, trials: number, seed: number): TrialResult[] {
  const totalMs = 4000 + paths.length * weapons.length * trials * 3600;
  const links = condition.links.map((l, i) => {
    if (condition.name === 'target-hiccups' && i === 1) return { ...l, stalls: hiccupStalls(seed, totalMs) };
    if (condition.name === 'shooter-hiccups' && i === 0) return { ...l, stalls: hiccupStalls(seed, totalMs) };
    return l;
  }) as [PlayerLink, PlayerLink];
  const duel = new Duel({ seed, links, server: { lagCompensation: parseCompensation(compensation) } });
  let plan: TrialPlan | null = null;
  duel.pilots = [shooterPilot(duel, () => plan), targetPilot(() => plan)];
  const rng = seededRng(seed * 4099 + 7);
  // Join, count down, start.
  for (let t = 0; t < 10_000 && !duel.playing; t += 50) duel.run(duel.now + 50);
  if (!duel.playing) throw new Error(`${condition.name}: the round did not start`);
  const out: TrialResult[] = [];
  for (const weapon of weapons) {
    for (const path of paths) {
      for (let n = 0; n < trials; n++) {
        const dir: 1 | -1 = n % 2 === 0 ? 1 : -1;
        const boost = path === 'boost';
        // Crossing paths start well to one side, so the target passes the line of fire about when the shot arrives.
        const startX = path === 'boost' ? SCREEN_WIDTH / 2 - dir * 560 : path === 'cross' ? SCREEN_WIDTH / 2 - dir * 380 : SCREEN_WIDTH / 2 - dir * 60;
        const start = duel.now;
        duel.place(
          [
            { ...SHOOTER_AT, rotation: 180 },
            { x: startX, y: ROW_Y, rotation: dir === 1 ? 270 : 90 },
          ],
          boost,
        );
        const motionAt = start + SETTLE_MS;
        plan = {
          path,
          weapon,
          dir,
          motionAt,
          fireAt: motionAt + (boost ? 250 + rng() * 200 : 350 + rng() * 500),
          jukeAt: motionAt + 500 + rng() * 900,
          weavePhase: rng(),
        };
        const before = duel.shots.length;
        duel.run(plan.fireAt + 2400);
        const mine = duel.shots.slice(before).filter((r) => r.owner === 0 && r.kind === weapon);
        const r = mine[0];
        if (!r) continue;
        out.push({
          ...r,
          condition: condition.name,
          compensation,
          path,
          weapon,
          seed,
          viewLagTicks: r.aimRenderTick !== null ? r.bornTick - r.aimRenderTick : null,
        });
        // Let the laser cool down between laser trials.
        if (weapon === 'laser') duel.run(duel.now + LASER_BEAM_COOLDOWN * 1000);
      }
    }
  }
  return out;
}

// --- closed-loop duels ---------------------------------------------------------------------------------------------------------

export interface DuelResult {
  condition: string;
  compensation: string;
  seed: number;
  /** Per player (0 = the first link): shots fired, hits, lasers fired, laser hits; what screens said. */
  players: Array<{
    shots: number;
    hits: number;
    lasers: number;
    laserHits: number;
    /** Own shots the player saw hit, and of those the ones the server did not count. */
    sawHit: number;
    sawHitMissed: number;
    /** Hits taken that the victim's screen never showed touching. */
    takenUnseen: number;
    taken: number;
  }>;
}

export function runDuel(condition: Condition, compensation: string, seconds: number, seed: number, swap: boolean): DuelResult {
  const totalMs = 6000 + seconds * 1000;
  let links = condition.links.map((l, i) => {
    if (condition.name === 'target-hiccups' && i === 1) return { ...l, stalls: hiccupStalls(seed, totalMs) };
    if (condition.name === 'shooter-hiccups' && i === 0) return { ...l, stalls: hiccupStalls(seed, totalMs) };
    return l;
  }) as [PlayerLink, PlayerLink];
  if (swap) links = [links[1], links[0]];
  const duel = new Duel({ seed, links, server: { lagCompensation: parseCompensation(compensation) } });
  duel.pilots = [duellist(seed * 13 + 1), duellist(seed * 13 + 2)];
  for (let t = 0; t < 10_000 && !duel.playing; t += 50) duel.run(duel.now + 50);
  const from = duel.now + 2000;
  duel.run(from + seconds * 1000);
  const shots = duel.shots.filter((r) => r.firedAt >= from && r.done);
  const players = ([0, 1] as const).map((i) => {
    const own = shots.filter((r) => r.owner === i);
    const taken = shots.filter((r) => r.owner !== i && r.serverHit);
    return {
      shots: own.filter((r) => r.kind === 'shot').length,
      hits: own.filter((r) => r.kind === 'shot' && r.serverHit).length,
      lasers: own.filter((r) => r.kind === 'laser').length,
      laserHits: own.filter((r) => r.kind === 'laser' && r.serverHit).length,
      sawHit: own.filter((r) => r.kind === 'shot' && r.shooterSaw).length,
      sawHitMissed: own.filter((r) => r.kind === 'shot' && r.shooterSaw && !r.serverHit).length,
      takenUnseen: taken.filter((r) => !r.targetSaw).length,
      taken: taken.length,
    };
  });
  // Report in the condition's order: player 0 is always the first link of the condition.
  return { condition: condition.name, compensation, seed, players: swap ? [players[1], players[0]] as DuelResult['players'] : players };
}

// --- reports -------------------------------------------------------------------------------------------------------------------

const pct = (n: number, d: number): string => (d > 0 ? `${((100 * n) / d).toFixed(0)}` : '–');
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export function controlledMarkdown(results: TrialResult[], conditions: readonly Condition[], variants: string[]): string {
  const lines = [
    '# Combat lab: controlled trials',
    '',
    'The shooter stands still and fires once per trial, aimed by its own screen: shots lead the drawn target by its drawn motion (a perfect human), beams point at it. The target flies a scripted path 400 px away. ' +
      '**server** = the server counted a hit; **saw** = the shooter\'s screen showed its drawn shot touching the drawn target (beams: the press was on target); ' +
      '**saw→missed** = of the shots the shooter saw hit, the share the server did not count; **server hit, not seen** = of the server\'s hits, the share whose drawn shot never touched the target\'s drawn ship before it was told (its ship is respawned the moment the snapshot says so); ' +
      '**view lag** = server tick the shot was born on, less the render tick the shooter aimed by (ms); **miss px** = mean closest approach of the server\'s misses, beyond contact; ' +
      '**target gap** = for hits, how far short of the target\'s drawn ship its drawn shot still was when the target was told (px); **rewound px** = for hits, how far the target had moved on from where the server judged it (lag compensation; 0 without).',
  ];
  for (const weapon of ['shot', 'laser'] as const) {
    const byWeapon = results.filter((r) => r.weapon === weapon);
    if (!byWeapon.length) continue;
    lines.push('', `## ${weapon === 'shot' ? 'Shots (projectiles, 500 px/s)' : 'Laser Beam (a ray, 0.3 s)'}`, '');
    lines.push(
      '| condition | compensation | path | n | server % | saw % | saw→missed % | server hit, not seen % | view lag ms | miss px | target gap px | rewound px |',
      '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    );
    for (const c of conditions) {
      for (const v of variants) {
        for (const path of PATHS) {
          const rs = byWeapon.filter((r) => r.condition === c.name && r.compensation === v && r.path === path);
          if (!rs.length) continue;
          const server = rs.filter((r) => r.serverHit).length;
          const saw = rs.filter((r) => (weapon === 'laser' ? r.aimedHit : r.shooterSaw)).length;
          const sawMissed = rs.filter((r) => (weapon === 'laser' ? r.aimedHit : r.shooterSaw) && !r.serverHit).length;
          const unseen = rs.filter((r) => r.serverHit && !r.targetSaw).length;
          const lag = mean(rs.map((r) => r.viewLagTicks).filter((x): x is number => x !== null)) * TICK_MS;
          const contact = weapon === 'shot' ? SHOT_CONTACT : PLAYER_RADIUS;
          const miss = mean(rs.filter((r) => !r.serverHit).map((r) => r.serverClosest - contact));
          const hits = rs.filter((r) => r.serverHit);
          const gap = mean(hits.filter((r) => Number.isFinite(r.targetClosest)).map((r) => Math.max(0, r.targetClosest - contact)));
          const rewound = mean(hits.map((r) => r.rewoundPx));
          const f = (x: number): string => (Number.isFinite(x) ? x.toFixed(0) : '–');
          lines.push(
            `| ${c.name} | ${v} | ${path} | ${rs.length} | ${pct(server, rs.length)} | ${pct(saw, rs.length)} | ${pct(sawMissed, saw)} | ${pct(unseen, server)} | ${lag.toFixed(0)} | ${f(miss)} | ${weapon === 'shot' ? f(gap) : '–'} | ${f(rewound)} |`,
          );
        }
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function duelMarkdown(results: DuelResult[], conditions: readonly Condition[], variants: string[]): string {
  const lines = [
    '# Combat lab: closed-loop duels',
    '',
    'Two duellists that aim (leading by drawn motion) and dodge by their own screens, in an empty arena. Each seed is played twice with the links swapped, so the bots\' own differences cancel; P1 is the condition\'s first link (the shooter of the controlled grid). ' +
      'Accuracy = server hits per shot fired. **saw→missed** = of the shots their owner saw hit, the share that did not count. **unseen** = of the hits a player took, the share their screen never showed touching them.',
    '',
    '| condition | compensation | P1 accuracy % | P2 accuracy % | P1 hits /min | P2 hits /min | P1 saw→missed % | P2 saw→missed % | P1 unseen % | P2 unseen % | lasers P1/P2 hit % |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|',
  ];
  for (const c of conditions) {
    for (const v of variants) {
      const rs = results.filter((r) => r.condition === c.name && r.compensation === v);
      if (!rs.length) continue;
      const sum = (i: 0 | 1, k: keyof DuelResult['players'][number]): number => rs.reduce((a, r) => a + (r.players[i]?.[k] ?? 0), 0);
      const minutes = (rs.length * (rs[0] as unknown as { seconds?: number }).seconds!) / 60;
      const perMin = (i: 0 | 1): string => (sum(i, 'hits') / minutes).toFixed(1);
      lines.push(
        `| ${c.name} | ${v} | ${pct(sum(0, 'hits'), sum(0, 'shots'))} | ${pct(sum(1, 'hits'), sum(1, 'shots'))} | ${perMin(0)} | ${perMin(1)} | ${pct(sum(0, 'sawHitMissed'), sum(0, 'sawHit'))} | ${pct(sum(1, 'sawHitMissed'), sum(1, 'sawHit'))} | ${pct(sum(0, 'takenUnseen'), sum(0, 'taken'))} | ${pct(sum(1, 'takenUnseen'), sum(1, 'taken'))} | ${pct(sum(0, 'laserHits'), sum(0, 'lasers'))}/${pct(sum(1, 'laserHits'), sum(1, 'lasers'))} |`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

// --- command line ----------------------------------------------------------------------------------------------------------------

function main(): void {
  const args = process.argv.slice(2);
  const value = (name: string): string | undefined => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const seedText = value('seeds') ?? '1-4';
  const range = /^(\d+)-(\d+)$/.exec(seedText);
  const seeds = range ? Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => Number(range[1]) + i) : seedText.split(',').map(Number);
  const variants = (value('compensation') ?? 'none').split(',');
  for (const v of variants) parseCompensation(v);
  const wanted = value('conditions')?.split(',');
  const conditions = wanted ? wanted.map((n) => CONDITIONS.find((c) => c.name === n) ?? fail(`no condition ${n}`)) : [...CONDITIONS];
  const paths = (value('paths')?.split(',') ?? PATHS) as Path[];
  const weapons = (value('weapons')?.split(',') ?? ['shot', 'laser']) as Array<'shot' | 'laser'>;
  const kind = args[0] === 'duels' ? 'duels' : 'controlled';
  const started = Date.now();
  let markdown: string;
  let json: unknown;
  if (kind === 'controlled') {
    const trials = Number(value('trials') ?? 24);
    const results: TrialResult[] = [];
    for (const c of conditions) {
      for (const v of variants) for (const seed of seeds) results.push(...runControlled(c, v, paths, weapons, Math.ceil(trials / seeds.length), seed));
      process.stdout.write(`${c.name} done\n`);
    }
    markdown = controlledMarkdown(results, conditions, variants);
    json = results;
  } else {
    const seconds = Number(value('seconds') ?? 90);
    const results: DuelResult[] = [];
    for (const c of conditions) {
      for (const v of variants) for (const seed of seeds) for (const swap of [false, true]) results.push({ ...runDuel(c, v, seconds, seed, swap), seconds } as DuelResult);
      process.stdout.write(`${c.name} done\n`);
    }
    markdown = duelMarkdown(results, conditions, variants);
    json = results;
  }
  const root = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
  const dir = join(root, 'lab', 'results', `${new Date().toISOString().replaceAll(':', '-').replace('.', '-')}-combat-${kind}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ createdAt: new Date().toISOString(), kind, seeds, variants, results: json }, null, 1));
  writeFileSync(join(dir, 'report.md'), markdown);
  console.log(markdown);
  console.log(`${((Date.now() - started) / 1000).toFixed(0)} s. Report: ${join(dir, 'report.md')}`);
}

function fail(message: string): never {
  throw new Error(message);
}

if (process.argv[1]?.endsWith('combat.js')) main();
