/**
 * The offline network lab's command line. See docs/multiplayer-prediction.md.
 *
 *   npm run lab:sim                                    every scenario, the standard variants, seeds 1-5
 *   npm run lab:sim -- --scenarios up-stalls,combat --variants legacy/trim,bounded/catchup --seeds 1-3
 *
 * A variant is a client prediction strategy and a server input policy: `legacy/trim` is the code before this work.
 *
 * Every client draws the others with `--interpolation` (default `fixed`, the drawing these tables were first measured with). The
 * bots steer by what they see, so another interpolation flies other paths through the same conditions: compare prediction
 * variants with the interpolation held the same. docs/multiplayer-interpolation.md has the interpolation lab (`lab:interp`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInterpolationStrategy } from '../../src/net/client/interpolation';
import { isPredictionStrategy } from '../../src/net/client/prediction';
import { INPUT_POLICIES, type InputPolicy } from '../../src/net/protocol';
import { runSim, type SimResult } from './netsim';
import { SIM_SCENARIOS } from './scenarios';
import { simMarkdown, type Variant } from './summary';

const STANDARD_VARIANTS = 'legacy/trim,smoothed/trim,bounded/trim,legacy/catchup,expiry/catchup,neutral/catchup,bounded/catchup';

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

const variants = (value('variants') ?? STANDARD_VARIANTS).split(',').map((text): Variant => {
  const [strategy = '', policy = 'catchup'] = text.split('/');
  if (!isPredictionStrategy(strategy)) fail(`no strategy "${strategy}"`);
  if (!(INPUT_POLICIES as readonly string[]).includes(policy)) fail(`no input policy "${policy}" (${INPUT_POLICIES.join(', ')})`);
  return { strategy, inputPolicy: policy as InputPolicy };
});
const wanted = value('scenarios')?.split(',');
const scenarios = wanted ? wanted.map((n) => SIM_SCENARIOS.find((s) => s.name === n) ?? fail(`no scenario "${n}"`)) : [...SIM_SCENARIOS];
const seeds = seedList(value('seeds') ?? '1-5');
const interpolation = value('interpolation') ?? 'fixed';
if (!isInterpolationStrategy(interpolation)) fail(`no interpolation strategy "${interpolation}"`);

function fail(message: string): never {
  throw new Error(message);
}

const results: SimResult[] = [];
const started = Date.now();
for (const scenario of scenarios) {
  for (const { strategy, inputPolicy } of variants) {
    for (const seed of seeds) {
      results.push(runSim(scenario, { strategy, inputPolicy, seed, interpolation }));
    }
  }
  process.stdout.write(`${scenario.name} done\n`);
}
const markdown = simMarkdown(results, scenarios, variants, seeds);
const dir = join(root, 'lab', 'results', `${new Date().toISOString().replaceAll(':', '-').replace('.', '-')}-sim`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'report.json'), JSON.stringify({ createdAt: new Date().toISOString(), seeds, variants, interpolation, results }, null, 2));
writeFileSync(join(dir, 'report.md'), markdown);
console.log(markdown);
console.log(`${results.length} runs in ${((Date.now() - started) / 1000).toFixed(0)} s. Report: ${join(dir, 'report.md')}`);
