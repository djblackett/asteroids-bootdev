/**
 * Phase 0: how much do the packet lab's figures vary from run to run? Sizes the repetitions of the transport experiments
 * (docs/transport-lab-design.md). Reads lab reports; the run is the unit: a run's value is the mean over its four players.
 *
 *   node research/transport-lab/phase0/variance.mjs <report dir>... [--json]
 */
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const METRICS = ['underrunPct', 'underrunMaxMs', 'snapshotGapP99Ms', 'snapshotGapMaxMs', 'snapshotAgeP95Ms', 'correctionsPerMin', 'remoteJumpsPerMin', 'remoteErrorP95Px', 'linkDownLossPct'];
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => (xs.length < 2 ? null : Math.sqrt(xs.reduce((a, x) => a + (x - mean(xs)) ** 2, 0) / (xs.length - 1)));
const r = (v) => (v === null || v === undefined ? null : Math.round(v * 100) / 100);

const steps = new Map();
for (const dir of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
  const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
  for (const step of report.steps) {
    const cell = steps.get(step.title) ?? { runs: [], disturbed: 0 };
    steps.set(step.title, cell);
    const players = Object.values(step.players);
    if (step.host.disturbed || players.some((p) => (p.measuredFrames ?? 0) < step.measuredSeconds * 15)) {
      cell.disturbed++;
      continue;
    }
    cell.runs.push({ run: basename(dir).slice(0, 19), ...Object.fromEntries(METRICS.map((m) => [m, players.map((p) => p[m]).filter((v) => typeof v === 'number')])) });
  }
}
const out = [];
for (const [title, { runs, disturbed }] of steps) {
  const row = { step: title, clean: runs.length, disturbed };
  for (const m of METRICS) {
    const perRun = runs.filter((x) => x[m].length).map((x) => mean(x[m]));
    row[m] = perRun.length ? { mean: r(mean(perRun)), sdRuns: r(sd(perRun)), sdPlayers: r(mean(runs.filter((x) => x[m].length > 1).map((x) => sd(x[m])))), runs: perRun.map(r) } : null;
  }
  out.push(row);
}
if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 1));
else for (const o of out) console.log(`${o.step} | clean ${o.clean} (+${o.disturbed}d) | ` + METRICS.map((m) => `${m} ${o[m] ? `${o[m].mean}±${o[m].sdRuns ?? '-'} [${o[m].runs.join(',')}]` : '-'}`).join(' | '));
