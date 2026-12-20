// Summarises a V8 .cpuprofile (node --cpu-prof): self time by function, and inclusive time for a few named roots.
//
//   node --cpu-prof --cpu-prof-dir results/tmp/prof dist/bench.js verify --impl ts --file results/corpus/bot-longest.json --reps 20
//   node harness/profile-summary.mjs results/tmp/prof/<file>.cpuprofile [top=25] [root names, comma separated]
import fs from 'node:fs';

const [file, topArg = '25', rootsArg = ''] = process.argv.slice(2);
if (!file) throw new Error('usage: profile-summary.mjs <file.cpuprofile> [top] [roots]');
const prof = JSON.parse(fs.readFileSync(file, 'utf8'));
const byId = new Map(prof.nodes.map((n) => [n.id, n]));
const parent = new Map();
for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const dt = new Map();
for (let i = 0; i < prof.samples.length; i++) dt.set(prof.samples[i], (dt.get(prof.samples[i]) ?? 0) + (prof.timeDeltas[i] ?? 0));
const total = [...dt.values()].reduce((a, b) => a + b, 0);
const label = (n) => {
  const f = n.callFrame;
  const where = f.url ? `${f.url.split(/[\\/]/).slice(-2).join('/')}:${f.lineNumber + 1}` : '';
  return `${f.functionName || '(anonymous)'} ${where}`.trim();
};
const self = new Map();
for (const [id, t] of dt) {
  const l = label(byId.get(id));
  self.set(l, (self.get(l) ?? 0) + t);
}
const pct = (t) => ((100 * t) / total).toFixed(1).padStart(5);
console.log(`total sampled ${(total / 1000).toFixed(0)} ms\n\n| self % | self ms | function |\n|---:|---:|---|`);
for (const [l, t] of [...self].sort((a, b) => b[1] - a[1]).slice(0, Number(topArg))) console.log(`| ${pct(t)} | ${(t / 1000).toFixed(0)} | \`${l}\` |`);

// Inclusive time: a sample counts once for a root name if that name is anywhere on its stack.
const roots = rootsArg.split(',').filter(Boolean);
if (roots.length) {
  console.log('\n| inclusive % | function |\n|---:|---|');
  for (const r of roots) {
    let t = 0;
    for (const [id, d] of dt) {
      for (let n = id; n !== undefined; n = parent.get(n)) {
        if (byId.get(n).callFrame.functionName === r) {
          t += d;
          break;
        }
      }
    }
    console.log(`| ${pct(t)} | \`${r}\` |`);
  }
}
