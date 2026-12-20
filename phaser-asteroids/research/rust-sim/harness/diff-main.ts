// node research/rust-sim/dist/diff.js [--quick] [--seeds N]
// The full differential sweep: frozen ranked fixtures through the Rust verifier (results must equal the recorded ones byte for byte),
// bot replays and random-input runs in lockstep with the TypeScript sim (state digests every tick), and adversarial replays (the
// Rust verifier's verdict JSON must equal the TypeScript verifier's).
import { verifyReplay } from '../../../src/replay/verifier';
import { botInputs, runCoop, runFrames, runInputs, runLocal, type RunResult } from './differential';
import { adversarialReplays } from './adversarial';
import { Hh } from './wasm';
import { loadFixtures, WASM_FILE } from './common';

function line(r: RunResult): string {
  const d = r.divergence;
  const status = d ? `DIVERGED at tick ${d.tick}` : 'identical';
  return `| ${r.name} | ${r.ticks} | ${r.checks} | ${r.score} | ${r.gameOver ? 'yes' : 'no'} | ${status} |`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const quick = args.includes('--quick');
  const seedsArg = args.indexOf('--seeds');
  const seeds = seedsArg >= 0 ? Number(args[seedsArg + 1]) : quick ? 3 : 12;
  const hh = await Hh.load(WASM_FILE);
  let failures = 0;

  console.log('## Frozen 1.2.0 fixtures through the Rust verifier\n');
  console.log('| fixture | ticks | Rust result = recorded | Rust result = live TS |');
  console.log('|---|---|---|---|');
  for (const f of loadFixtures()) {
    const text = JSON.stringify(f.replay);
    const rust = hh.verify(text, f.options);
    const want = JSON.stringify(f.expected);
    const live = JSON.stringify(verifyReplay(text, f.options));
    const ok = rust === want;
    if (!ok || rust !== live) failures++;
    console.log(`| ${f.name} | ${(f.expected as { totalTicks: number }).totalTicks} | ${ok ? 'yes' : 'NO'} | ${rust === live ? 'yes' : 'NO'} |`);
    if (!ok) console.log(`\n  rust: ${rust.slice(0, 400)}\n  want: ${want.slice(0, 400)}\n`);
  }

  console.log('\n## Lockstep runs (full state digest after every tick)\n');
  console.log('| run | ticks | checks | score | game over | result |');
  console.log('|---|---|---|---|---|---|');
  const runs: RunResult[] = [];
  const show = (r: RunResult) => {
    runs.push(r);
    console.log(line(r));
    if (r.divergence) {
      failures++;
      for (const f of r.divergence.fields) console.log(`    ${f.path}: ts ${f.ts} / rust ${f.rust}`);
    }
  };
  for (let i = 0; i < seeds; i++) {
    const seed = (0x9e3779b9 * (i + 1)) >>> 0;
    const modes = [{ stress: false }, { stress: true }, { spin: true }] as const;
    const m = modes[i % modes.length]!;
    const { inputs } = botInputs(seed, { ...m, maxTicks: quick ? 6000 : 108000 });
    show(runInputs(hh, `bot ${Object.keys(m)[0]}=${Object.values(m)[0]} seed ${seed}`, seed, inputs));
  }
  for (let i = 0; i < seeds; i++) {
    const seed = (0x85ebca6b * (i + 3)) >>> 0;
    show(runLocal(hh, `local 2P${i % 3 === 1 ? ' shared' : ''}${i % 3 === 2 ? ' ff' : ''} seed ${seed}`, seed, quick ? 4000 : 20000, { shared: i % 3 === 1, ff: i % 3 === 2 }));
  }
  for (let i = 0; i < seeds; i++) {
    const seed = (0xc2b2ae35 * (i + 5)) >>> 0;
    show(runCoop(hh, `online co-op seed ${seed}`, seed, quick ? 6000 : 36000));
  }
  for (let i = 0; i < Math.ceil(seeds / 2); i++) {
    const seed = (0x27d4eb2f * (i + 7)) >>> 0;
    show(runFrames(hh, `variable frames (pow-exact) seed ${seed}`, seed, quick ? 4000 : 20000));
  }
  console.log('\n### Outside the contract: arbitrary frame times (Math.pow with any exponent)\n');
  console.log('| run | frames | checks | score | game over | result |');
  console.log('|---|---|---|---|---|---|');
  for (let i = 0; i < Math.ceil(seeds / 2); i++) {
    const seed = (0x165667b1 * (i + 11)) >>> 0;
    const r = runFrames(hh, `arbitrary frames seed ${seed}`, seed, quick ? 2000 : 6000, true);
    console.log(line(r));
    if (r.divergence) console.log(`    first: ${r.divergence.fields[0]?.path}: ts ${r.divergence.fields[0]?.ts} / rust ${r.divergence.fields[0]?.rust}`);
  }

  console.log('\n## Adversarial and malformed replays (Rust verdict JSON = TypeScript verdict JSON)\n');
  let adv = 0;
  let advBad = 0;
  for (const c of adversarialReplays(loadFixtures())) {
    adv++;
    const ts = JSON.stringify(verifyReplay(c.text, c.options));
    const rust = hh.verify(c.text, c.options);
    if (ts !== rust && !(c.parseError && JSON.parse(rust).valid === false && JSON.parse(ts).valid === false)) {
      advBad++;
      failures++;
      console.log(`- ${c.name}\n    ts:   ${ts.slice(0, 300)}\n    rust: ${rust.slice(0, 300)}`);
    }
  }
  console.log(`${adv - advBad}/${adv} identical verdicts${advBad ? '' : ' (parse-error wording is allowed to differ; see report)'}`);

  const ticks = runs.reduce((s, r) => s + r.ticks, 0);
  console.log(`\n${runs.length} lockstep runs, ${ticks} ticks compared; ${failures ? `${failures} FAILURE(S)` : 'no divergence'}`);
  process.exitCode = failures ? 1 : 0;
}

await main();
