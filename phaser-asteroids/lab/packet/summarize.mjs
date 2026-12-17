/**
 * Pools lab reports of tours run at several layers (docs/multiplayer-packet-lab.md#comparing-layers) into one comparison:
 * for every step, each layer's observed impairment beside what it did to play.
 *
 *   node lab/packet/summarize.mjs <report dir or report.json> ... [--compact] [--out file.md] [--json file.json]
 *
 * --compact: one table per tour, a row per step and layer, with the columns in COMPACT.
 *
 * Every player of every run counts as one sample of a step, except in steps marked DISTURBED, which are left out and counted.
 * A cell is the mean over the samples; [a–b] is the range of the runs' own means, when there is more than one run.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLAYERS = ['p1', 'p2', 'p3', 'p4'];

/** What the link did (observed), then what the player saw (outcome). Units in the labels. */
export const OBSERVED = [
  ['rttMeanMs', 'game rtt ms'],
  ['snapshotGapP99Ms', 'snap gap p99 ms'],
  ['snapshotGapMaxMs', 'snap gap max ms'],
  ['linkDownLossPct', 'pkt loss ↓ %'],
  ['tcpRetransDownPct', 'tcp retrans ↓ %'],
  ['tcpRtoMaxMs', 'tcp rto max ms'],
  ['messagesLostPerMin', 'msgs lost /min'],
];
export const OUTCOME = [
  ['correctionsPerMin', 'corrections /min'],
  ['correctionMaxPx', 'correction max px'],
  ['snaps', 'snaps'],
  ['heldPct', 'held %'],
  ['remoteJumpsPerMin', 'remote jumps /min'],
  ['worldJumpsPerMin', 'asteroid jumps /min'],
  ['renderDelayP50Ms', 'others drawn p50 ms'],
  ['underrunPct', 'underrun %'],
  ['underrunMaxMs', 'longest underrun ms'],
  ['remoteErrorP95Px', 'remote err p95 px'],
  ['recoveryMaxMs', 'recovery max ms'],
];

/** The figures a release decision turns on, for one table per tour. */
export const COMPACT = [
  ['rttMeanMs', 'rtt'],
  ['snapshotGapP99Ms', 'gap p99'],
  ['snapshotGapMaxMs', 'gap max'],
  ['linkDownLossPct', 'loss ↓%'],
  ['tcpRetransDownPct', 'retx ↓%'],
  ['messagesLostPerMin', 'lost /min'],
  ['correctionsPerMin', 'corr /min'],
  ['correctionMaxPx', 'corr max px'],
  ['heldPct', 'held %'],
  ['renderDelayP50Ms', 'drawn p50'],
  ['underrunPct', 'underrun %'],
  ['underrunMaxMs', 'underrun max'],
  ['remoteJumpsPerMin', 'jumps /min'],
  ['remoteErrorP95Px', 'err p95 px'],
];

export function loadReport(path) {
  const file = existsSync(path) && statSync(path).isDirectory() ? join(path, 'report.json') : path;
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** `release-ladder-packet-bounded-catchup-hybrid` → family and layer. */
export function identify(report) {
  const m = /^(.*)-(packet|message|stream)-[a-z]+-[a-z]+-[a-z]+$/.exec(report.name);
  return m ? { family: m[1], variant: m[2] } : { family: report.name.replace(/-[a-z]+-[a-z]+-[a-z]+$/, ''), variant: 'packet' };
}

/** A page that drew under a quarter of the step's frames was hidden or frozen (reports made before the recorder said so itself). */
const idle = (step) => PLAYERS.some((p) => (step.players[p]?.measuredFrames ?? 0) < step.measuredSeconds * 60 * 0.25);

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** family → step title → variant → { runs: [[player values per metric]], disturbed } */
export function pool(reports) {
  const table = new Map();
  for (const report of reports) {
    const { family, variant } = identify(report);
    const steps = table.get(family) ?? new Map();
    table.set(family, steps);
    for (const step of report.steps) {
      const byVariant = steps.get(step.title) ?? new Map();
      steps.set(step.title, byVariant);
      const cell = byVariant.get(variant) ?? { runs: [], disturbed: 0, conditions: step.conditions };
      byVariant.set(variant, cell);
      if (step.host.disturbed || idle(step)) {
        cell.disturbed++;
        continue;
      }
      const minutes = step.measuredSeconds / 60;
      cell.runs.push(
        PLAYERS.map((p) => ({ ...step.players[p], messagesLostPerMin: minutes > 0 ? step.players[p].messagesDropped / minutes : null })),
      );
    }
  }
  return table;
}

/** Mean over every player sample of every run, and the range of the run means. */
export function summarize(cell, key) {
  const runMeans = cell.runs.map((players) => mean(players.map((p) => p[key]).filter((v) => typeof v === 'number'))).filter((v) => v !== null);
  const all = cell.runs.flatMap((players) => players.map((p) => p[key]).filter((v) => typeof v === 'number'));
  return { mean: mean(all), min: runMeans.length ? Math.min(...runMeans) : null, max: runMeans.length ? Math.max(...runMeans) : null, runs: runMeans.length };
}

const fmt = (v) => (v === null || v === undefined ? '-' : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));

function cellText(s) {
  if (s.mean === null) return '-';
  return s.runs > 1 && s.max - s.min > 0 ? `${fmt(s.mean)} [${fmt(s.min)}–${fmt(s.max)}]` : fmt(s.mean);
}

export function markdown(table, order = ['packet', 'message', 'stream']) {
  const lines = ['# Layer comparison', '', 'Mean over every player of every clean run; [a–b] is the range of the runs\' own means. Disturbed steps are left out.'];
  for (const [family, steps] of table) {
    lines.push('', `## ${family}`);
    for (const [title, byVariant] of steps) {
      const variants = order.filter((v) => byVariant.has(v));
      const runs = variants.map((v) => `${v} ${byVariant.get(v).runs.length}${byVariant.get(v).disturbed ? ` (+${byVariant.get(v).disturbed} disturbed)` : ''}`).join(', ');
      lines.push('', `### ${title}`, '', `Runs: ${runs}.`, '');
      for (const v of variants) lines.push(`- ${v}: ${byVariant.get(v).conditions}`);
      for (const [heading, columns] of [['Observed', OBSERVED], ['Outcome', OUTCOME]]) {
        lines.push('', `| ${heading} | ${variants.join(' | ')} |`, `|---|${variants.map(() => '---:').join('|')}|`);
        for (const [key, label] of columns) lines.push(`| ${label} | ${variants.map((v) => cellText(summarize(byVariant.get(v), key))).join(' | ')} |`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function compact(table, order = ['packet', 'message', 'stream']) {
  const lines = [
    '# Layer comparison',
    '',
    "Mean over every player of every clean run; [a–b] is the range of the runs' own means. Disturbed steps are left out. Times in ms.",
  ];
  for (const [family, steps] of table) {
    lines.push('', `## ${family}`, '', `| step | layer | runs | ${COMPACT.map(([, l]) => l).join(' | ')} |`, `|---|---|---:|${COMPACT.map(() => '---:').join('|')}|`);
    for (const [title, byVariant] of steps) {
      for (const v of order.filter((x) => byVariant.has(x))) {
        const cell = byVariant.get(v);
        const runs = `${cell.runs.length}${cell.disturbed ? ` (+${cell.disturbed}d)` : ''}`;
        lines.push(`| ${title} | ${v} | ${runs} | ${COMPACT.map(([k]) => cellText(summarize(cell, k))).join(' | ')} |`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function json(table) {
  const out = {};
  for (const [family, steps] of table) {
    out[family] = {};
    for (const [title, byVariant] of steps) {
      out[family][title] = {};
      for (const [variant, cell] of byVariant) {
        out[family][title][variant] = { runs: cell.runs.length, disturbed: cell.disturbed, conditions: cell.conditions, metrics: Object.fromEntries([...OBSERVED, ...OUTCOME].map(([k]) => [k, summarize(cell, k)])) };
      }
    }
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const take = (flag) => {
    const i = args.indexOf(flag);
    if (i < 0) return undefined;
    const [value] = args.splice(i, 2).slice(1);
    return value;
  };
  const out = take('--out');
  const jsonOut = take('--json');
  const isCompact = args.includes('--compact');
  if (isCompact) args.splice(args.indexOf('--compact'), 1);
  if (args.length === 0) {
    console.error('usage: summarize.mjs <report dir or json> ... [--out file.md] [--json file.json]');
    process.exit(2);
  }
  const table = pool(args.map(loadReport));
  const text = isCompact ? compact(table) : markdown(table);
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(json(table), null, 2));
}
