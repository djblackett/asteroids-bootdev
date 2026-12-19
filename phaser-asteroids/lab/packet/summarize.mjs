/**
 * Pools lab reports of tours run at several layers (docs/multiplayer-packet-lab.md#comparing-layers) into one comparison:
 * for every step, each layer's observed impairment beside what it did to play.
 *
 *   node lab/packet/summarize.mjs <report dir or report.json> ... [--compact] [--out file.md] [--json file.json]
 *
 * --compact: one table per tour, a row per step and layer, with the columns in COMPACT.
 * --congestion: the same, with the columns in CONGESTION_COMPACT (docs/multiplayer-congestion.md).
 *
 * A layer is split by the server's configuration when the report name says it (`-legacy`, `-fresh`, `-nodeflate`,
 * `-proxied`): `packet fresh`, `packet legacy nodeflate`. Reports from before those suffixes are `packet` alone.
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

/** How congestion was handled, and recovered from: the figures docs/multiplayer-congestion.md compares. */
export const CONGESTION_COMPACT = [
  ['rttMeanMs', 'rtt'],
  ['ageAtStartMs', 'age start'],
  ['snapshotAgeP95Ms', 'age p95'],
  ['snapshotAgeMaxMs', 'age max'],
  ['ageAtEndMs', 'age end'],
  ['freshAfterMs', 'fresh after'],
  ['stalePct', 'never fresh %'],
  ['underrunMaxMs', 'underrun max'],
  ['snapshotGapMaxMs', 'gap max'],
  ['outSnapshotsPerSec', 'sent /s'],
  ['outSupersededPct', 'superseded %'],
  ['outBufferedMaxKiB', 'buffered KiB'],
  ['tcpSendQMaxKiB', 'send-q KiB'],
  ['netemBacklogMax', 'netem pkts'],
  ['linkDownKbps', 'wire ↓ kbit/s'],
  ['correctionsPerMin', 'corr /min'],
  ['heldPct', 'held %'],
  ['remoteErrorP95Px', 'err p95 px'],
];

const LAYERS = ['packet', 'message', 'stream'];
const CONFIGS = ['legacy nodeflate', 'legacy', 'fresh nodeflate', 'fresh'];

/**
 * `release-ladder-packet-bounded-catchup-hybrid` → family and layer; with the server's configuration after it
 * (`...-hybrid-fresh`, `...-hybrid-legacy-nodeflate-proxied`) the layer carries it too.
 */
export function identify(report) {
  const m = /^(.*)-(packet|message|stream)-[a-z]+-[a-z]+-[a-z]+(?:-(legacy|fresh))?(-nodeflate)?(-proxied)?$/.exec(report.name);
  if (!m) return { family: report.name.replace(/(-legacy|-fresh)?(-nodeflate)?(-proxied)?$/, '').replace(/-[a-z]+-[a-z]+-[a-z]+$/, ''), variant: 'packet' };
  const config = m[3] ? ` ${m[3]}${m[4] ? ' nodeflate' : ''}${m[5] ? ' proxied' : ''}` : '';
  return { family: m[1], variant: `${m[2]}${config}` };
}

/** The variants of a step in a stable order: by layer, then by configuration (the old server first). */
export function variantOrder(variants) {
  const rank = (v) => {
    const [layer, ...rest] = v.split(' ');
    const config = rest.filter((w) => w !== 'proxied').join(' ');
    return LAYERS.indexOf(layer) * 100 + (config ? CONFIGS.indexOf(config) + 1 : 0) * 2 + (rest.includes('proxied') ? 1 : 0);
  };
  return [...variants].sort((a, b) => rank(a) - rank(b));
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
        PLAYERS.map((p) => ({
          ...step.players[p],
          messagesLostPerMin: minutes > 0 ? step.players[p].messagesDropped / minutes : null,
          stalePct: typeof step.players[p].stillStale === 'boolean' && step.players[p].freshAfterMs !== null ? (step.players[p].stillStale ? 100 : 0) : null,
        })),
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

export function markdown(table) {
  const lines = ['# Layer comparison', '', 'Mean over every player of every clean run; [a–b] is the range of the runs\' own means. Disturbed steps are left out.'];
  for (const [family, steps] of table) {
    lines.push('', `## ${family}`);
    for (const [title, byVariant] of steps) {
      const variants = variantOrder(byVariant.keys());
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

export function compact(table, columns = COMPACT) {
  const lines = [
    '# Layer comparison',
    '',
    "Mean over every player of every clean run; [a–b] is the range of the runs' own means. Disturbed steps are left out. Times in ms.",
  ];
  for (const [family, steps] of table) {
    lines.push('', `## ${family}`, '', `| step | layer | runs | ${columns.map(([, l]) => l).join(' | ')} |`, `|---|---|---:|${columns.map(() => '---:').join('|')}|`);
    for (const [title, byVariant] of steps) {
      for (const v of variantOrder(byVariant.keys())) {
        const cell = byVariant.get(v);
        const runs = `${cell.runs.length}${cell.disturbed ? ` (+${cell.disturbed}d)` : ''}`;
        lines.push(`| ${title} | ${v} | ${runs} | ${columns.map(([k]) => cellText(summarize(cell, k))).join(' | ')} |`);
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
        out[family][title][variant] = { runs: cell.runs.length, disturbed: cell.disturbed, conditions: cell.conditions, metrics: Object.fromEntries([...OBSERVED, ...OUTCOME, ...CONGESTION_COMPACT].map(([k]) => [k, summarize(cell, k)])) };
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
  const isCongestion = args.includes('--congestion');
  if (isCongestion) args.splice(args.indexOf('--congestion'), 1);
  if (args.length === 0) {
    console.error('usage: summarize.mjs <report dir or json> ... [--out file.md] [--json file.json]');
    process.exit(2);
  }
  const table = pool(args.map(loadReport));
  const text = isCongestion ? compact(table, CONGESTION_COMPACT) : isCompact ? compact(table) : markdown(table);
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(json(table), null, 2));
}
