/** Tables of offline lab results: one per scenario, a row per strategy, each figure the mean over seeds (and its range). */
import type { PredictionStrategyName } from '../../src/net/client/prediction';
import type { InputPolicy } from '../../src/net/protocol';
import type { SimResult, SimScenario } from './netsim';

/** A client prediction strategy against a server input policy. */
export interface Variant {
  strategy: PredictionStrategyName;
  inputPolicy: InputPolicy;
}

type Numeric = Exclude<{ [K in keyof SimResult]-?: SimResult[K] extends number ? K : never }[keyof SimResult], 'seed'>;

const COLUMNS: Array<[Numeric | 'recoveryMeanMs' | 'recoveryMaxMs', string, number]> = [
  ['correctionsPerMin', 'corrections /min', 0],
  ['correctionP95Px', 'correction p95 px', 0],
  ['correctionMaxPx', 'correction max px', 0],
  ['snaps', 'snaps', 1],
  ['snapMaxPx', 'snap max px', 0],
  ['ownJumpsPerMin', 'jumps /min', 1],
  ['jumpMaxPx', 'jump max px', 0],
  ['predictionErrorP95Px', 'pred err p95 px', 1],
  ['screenErrorP95Px', 'screen err p95 px', 1],
  ['screenErrorMaxPx', 'screen err max px', 0],
  ['livePct', 'live %', 1],
  ['longestHoldMs', 'longest hold ms', 0],
  ['recoveryMeanMs', 'recovery mean ms', 0],
  ['recoveryMaxMs', 'recovery max ms', 0],
  ['hits', 'hits', 1],
];

/** Columns that report the largest value of a run. In the tables they show the largest of any run, then the mean of the runs' largest. */
const MAXIMA = new Set<string>(['correctionMaxPx', 'snapMaxPx', 'jumpMaxPx', 'screenErrorMaxPx', 'recoveryMaxMs']);

const pick = (r: SimResult, key: (typeof COLUMNS)[number][0]): number => {
  if (key === 'recoveryMeanMs') return r.recoveryMs.length ? r.recoveryMs.reduce((a, b) => a + b, 0) / r.recoveryMs.length : 0;
  if (key === 'recoveryMaxMs') return r.recoveryMs.length ? Math.max(...r.recoveryMs) : 0;
  return r[key];
};

export function simMarkdown(results: SimResult[], scenarios: readonly SimScenario[], variants: readonly Variant[], seeds: readonly number[]): string {
  const lines = [
    `# Offline network lab`,
    '',
    `Seeds ${seeds.join(', ')}. Each figure is the mean over seeds; the range follows in brackets where seeds disagree.`,
    '',
    `**Max columns** (correction max, snap max, jump max, screen err max, recovery max) are measurements, not bounds: each cell is the largest value seen in any run, then \`(mean N)\`, the mean of each run's largest. ` +
      `A worst case that no run happened to reach is a calculation from the constants, given in docs/multiplayer-prediction.md ("Measured and estimated worst cases").`,
  ];
  for (const scenario of scenarios) {
    const hasRecovery = (scenario.interruptions ?? []).length > 0;
    const columns = COLUMNS.filter(([key]) => hasRecovery || !key.startsWith('recovery'));
    lines.push('', `## ${scenario.name}: ${scenario.title}`, '', `| client / server | ${columns.map((c) => c[1]).join(' | ')} |`, `|---|${columns.map(() => '---:').join('|')}|`);
    for (const { strategy, inputPolicy } of variants) {
      const runs = results.filter((r) => r.scenario === scenario.name && r.strategy === strategy && r.inputPolicy === inputPolicy);
      if (!runs.length) continue;
      const cells = columns.map(([key, , places]) => {
        const values = runs.map((r) => pick(r, key));
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        const lo = Math.min(...values);
        const hi = Math.max(...values);
        const f = (v: number): string => v.toFixed(places);
        if (MAXIMA.has(key)) return lo === hi || values.length === 1 ? f(hi) : `${f(hi)} (mean ${f(mean)})`;
        return lo === hi || values.length === 1 ? f(mean) : `${f(mean)} [${f(lo)}–${f(hi)}]`;
      });
      lines.push(`| ${strategy} / ${inputPolicy} | ${cells.join(' | ')} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
