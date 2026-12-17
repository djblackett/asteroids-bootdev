/**
 * The offline interpolation lab's command line. See docs/multiplayer-interpolation.md.
 *
 *   npm run lab:interp                                          every interpolation scenario, the standard strategies, seeds 1-5
 *   npm run lab:interp -- --scenarios down-hiccups --strategies fixed,hybrid,hybrid:ship=0 --seeds 1-10
 *   npm run lab:interp -- --save-traces lab/results/traces      keep the recorded deliveries (gzipped JSON)
 *   npm run lab:interp -- --traces lab/results/traces           replay saved deliveries instead of recording
 *   npm run lab:interp -- --closed-loop                         also fly each strategy live (player 1 steers by what it draws)
 *
 * Each scenario and seed is played once (with the `fixed` interpolation and the default prediction), recording what player 1
 * received, when it drew, and where everything really was. Every strategy then replays that same delivery. A strategy name may
 * carry settings: `hybrid:ship=0,smoothingMs=0` (see `resolveInterpolation`).
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENTITY_KINDS, INTERPOLATION_STRATEGY_NAMES, resolveInterpolation } from '../../src/net/client/interpolation';
import { runSim, type SimScenario } from './netsim';
import { loadTrace, poolRemote, remoteMarkdown, replayRemote, saveTrace, type RemoteFigures, type RemoteRun, type RemoteTrace } from './remote';
import { INTERP_SCENARIOS, SIM_SCENARIOS } from './scenarios';

const root = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const args = process.argv.slice(2);
const value = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};

function seedList(text: string): number[] {
  const range = /^(\d+)-(\d+)$/.exec(text);
  if (range) {
    const out: number[] = [];
    for (let s = Number(range[1]); s <= Number(range[2]); s++) out.push(s);
    return out;
  }
  return text.split(',').map(Number);
}

// Settings use commas too (`hybrid:ship=0,smoothingMs=0`): when any strategy has settings, separate the strategies with `;`.
const strategyText = value('strategies') ?? INTERPOLATION_STRATEGY_NAMES.join(',');
const strategies = strategyText.split(strategyText.includes(';') ? ';' : ',').filter(Boolean);
for (const s of strategies) resolveInterpolation(s);
const all = [...INTERP_SCENARIOS, ...SIM_SCENARIOS.filter((s) => !INTERP_SCENARIOS.includes(s))];
const wanted = value('scenarios')?.split(',');
const scenarios: SimScenario[] = wanted
  ? wanted.map((n) => all.find((s) => s.name === n) ?? fail(`no scenario "${n}" (${all.map((s) => s.name).join(', ')})`))
  : [...INTERP_SCENARIOS];
const seeds = seedList(value('seeds') ?? '1-5');
const saveDir = value('save-traces');
const traceDir = value('traces');
const closedLoop = args.includes('--closed-loop');

function fail(message: string): never {
  throw new Error(message);
}

function traces(scenario: SimScenario): RemoteTrace[] {
  if (traceDir) {
    return readdirSync(traceDir)
      .filter((f) => f.startsWith(`${scenario.name}-seed`) && f.endsWith('.json.gz'))
      .map((f) => loadTrace(join(traceDir, f)))
      .filter((t) => seeds.includes(t.seed));
  }
  return seeds.map((seed) => {
    const result = runSim(scenario, { strategy: 'bounded', inputPolicy: 'catchup', seed, trace: true, interpolation: 'fixed' });
    const trace = result.trace as RemoteTrace;
    if (saveDir) {
      mkdirSync(saveDir, { recursive: true });
      saveTrace(join(saveDir, `${scenario.name}-seed${seed}.json.gz`), trace);
    }
    return trace;
  });
}

const started = Date.now();
const figures: RemoteFigures[] = [];
const loopFigures: RemoteFigures[] = [];
const sections: string[] = [];
for (const scenario of scenarios) {
  const recorded = traces(scenario);
  const rows: RemoteFigures[] = [];
  for (const strategy of strategies) {
    const runs: RemoteRun[] = recorded.map((t) => replayRemote(t, strategy));
    rows.push(poolRemote(runs));
  }
  figures.push(...rows);
  sections.push(remoteMarkdown(`${scenario.name}: ${scenario.title}`, rows, recorded.map((t) => t.seed)));
  if (closedLoop) {
    const loop: RemoteFigures[] = [];
    for (const strategy of strategies) {
      const runs = seeds.map((seed) => {
        const r = runSim(scenario, { strategy: 'bounded', inputPolicy: 'catchup', seed, trace: true, interpolation: strategy });
        return replayRemote(r.trace as RemoteTrace, strategy);
      });
      loop.push(poolRemote(runs));
    }
    loopFigures.push(...loop);
    sections.push(remoteMarkdown(`${scenario.name}, closed loop (player 1 steers by what each strategy draws)`, loop, seeds));
  }
  process.stdout.write(`${scenario.name} done (${((Date.now() - started) / 1000).toFixed(0)} s)\n`);
}

/** One line per scenario and strategy: the figures that decide. */
function headline(list: readonly RemoteFigures[]): string {
  const lines = [
    '| scenario | strategy | delay p50 / max ms | late % | underrun % | ship err p95 / max | asteroid err p95 / max | shot err p95 / max | jumps /min, all kinds | largest jump px | frozen %, asteroids / shots |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  const c = (v: number | null, p = 1): string => (v === null ? '–' : v.toFixed(p));
  for (const f of list) {
    const jumps = ENTITY_KINDS.reduce((s, k) => s + f.kinds[k].jumpsPerMin, 0);
    const largest = Math.max(...ENTITY_KINDS.map((k) => f.kinds[k].jumpMax));
    const k = f.kinds;
    lines.push(
      `| ${f.scenario} | ${f.strategy} | ${c(f.delayP50Ms, 0)} / ${c(f.delayMaxMs, 0)} | ${c(f.lateFramePct, 1)} | ${c(f.underrunPct, 2)} | ${c(k.ship.errorP95)} / ${c(k.ship.errorMax, 0)} | ${c(k.asteroid.errorP95)} / ${c(k.asteroid.errorMax, 0)} | ${c(k.shot.errorP95)} / ${c(k.shot.errorMax, 0)} | ${jumps.toFixed(1)} | ${largest.toFixed(0)} | ${c(k.asteroid.frozenPct, 1)} / ${c(k.shot.frozenPct, 1)} |`,
    );
  }
  return lines.join('\n');
}

const markdown = [
  '# Offline interpolation lab',
  '',
  `Seeds ${seeds.join(', ')}. Every strategy replays the same recorded delivery (snapshots, arrival times and frame times) of each scenario and seed. ` +
    'Percentiles are of all samples pooled over the seeds; every **max** is the largest single value seen in any run, not a mean of runs. ' +
    'Errors are against the server\'s state at the tick each frame claims to show; delay is true server time minus that tick (one-way latency included).',
  '',
  '## Headline',
  '',
  headline(figures),
  '',
  ...sections.flatMap((s) => [s, '']),
].join('\n');
const dir = join(root, 'lab', 'results', `${new Date().toISOString().replaceAll(':', '-').replace('.', '-')}-interp`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'report.json'), JSON.stringify({ createdAt: new Date().toISOString(), seeds, strategies, figures, closedLoop: loopFigures }, null, 2));
writeFileSync(join(dir, 'report.md'), markdown);
console.log(markdown);
console.log(`${scenarios.length} scenarios x ${strategies.length} strategies x ${seeds.length} seeds in ${((Date.now() - started) / 1000).toFixed(0)} s. Report: ${join(dir, 'report.md')}`);
