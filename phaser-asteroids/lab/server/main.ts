/**
 * The multiplayer network laboratory. See docs/multiplayer-lab.md.
 *
 *   npm run lab                          interactive: opens the console page, takes commands here
 *   npm run lab -- --tour normal         interactive, starting a tour once everyone is flying
 *   npm run lab -- --no-browser          serve only: open the printed URL yourself
 *   npm run lab:tour -- normal unstable  headless measurement runs, one fresh stack each, then exit
 *   npm run lab:tour                     every tour
 *   npm run lab -- --compare a.json b.json
 *   npm run lab:packet [-- --run-tours release-ladder-packet ...]   the same, inside the packet lab (docs/multiplayer-packet-lab.md)
 *
 * Both modes take --prediction <strategy> (every client; default bounded), --input-policy trim|catchup (the server; default
 * catchup) and --interpolation <strategy> (every client; default hybrid). `--prediction legacy --input-policy trim` is the
 * netcode before docs/multiplayer-prediction.md; `--interpolation fixed`, the drawing of others before
 * docs/multiplayer-interpolation.md.
 *
 * --compensation none|rewind:<ms>|... sets the server's ship-versus-ship lag compensation (default rewind:250; reports of any
 *   other are named for it; docs/multiplayer-combat.md).
 *
 * And --outbound legacy|fresh (the server's snapshot sending; default fresh) and --deflate on|off (default on):
 * `--outbound legacy --deflate off` is the server before docs/multiplayer-congestion.md. In the packet lab a packet-layer tour
 * connects the players straight to the server (direct mode), so its congestion handling meets the real congested socket;
 * --proxied keeps the relays in between, as every tour had before.
 */
import { compensationName, DEFAULT_LAG_COMPENSATION } from '../../src/net/server/compensation';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { release, type as osType } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isPredictionStrategy, PREDICTION_STRATEGY_NAMES } from '../../src/net/client/prediction';
import { INTERPOLATION_STRATEGY_NAMES, isInterpolationStrategy } from '../../src/net/client/interpolation';
import { INPUT_POLICIES, type InputPolicy } from '../../src/net/protocol';
import { DEFAULT_OUTBOUND_POLICY, OUTBOUND_POLICIES, type OutboundPolicy } from '../../src/net/server/outbound';
import { HELP } from '../shared/commands';
import { VIEWPORT, openBrowser, type LabBrowser } from './browser';
import { compareMarkdown, type Report } from './recorder';
import { loadScenarios, startStack, type Stack } from './stack';
import type { Tour } from './tours';

// Built to dist-lab/node/main.js, two levels below the package.
const root = resolve(fileURLToPath(import.meta.url), '..', '..', '..');

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const value = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};

/** Flags that take a value: their values are not tour names. */
const VALUED = new Set(['--prediction', '--input-policy', '--compensation', '--interpolation', '--tour', '--seed', '--mode', '--port', '--proxy-port', '--public-host', '--outbound', '--deflate']);

/** The server's side of a run: its outbound policy and compression. */
function serverChoice(): { outbound: OutboundPolicy; deflate: boolean } {
  const outbound = value('outbound') ?? DEFAULT_OUTBOUND_POLICY;
  if (!(OUTBOUND_POLICIES as readonly string[]).includes(outbound)) throw new Error(`--outbound is one of ${OUTBOUND_POLICIES.join(', ')}`);
  const deflate = value('deflate') ?? 'on';
  if (deflate !== 'on' && deflate !== 'off') throw new Error('--deflate is on or off');
  return { outbound: outbound as OutboundPolicy, deflate: deflate === 'on' };
}

/**
 * The packet lab: run by lab/packet/run.sh inside the helper's namespace. The console listens on the control link and each
 * player's port on that player's own link, on the fixed ports the edge relay forwards from `--public-host` (WSL's own address).
 * Binding the namespace's own addresses, never 0.0.0.0, keeps WSL's localhost forwarding from tracking these ports.
 */
const PACKET = flag('packet');
const packetOptions = PACKET
  ? { packet: true, bindHost: '10.231.0.2', playerHosts: ['10.231.1.2', '10.231.2.2', '10.231.3.2', '10.231.4.2'], hubPort: 8899, proxyPort: 9101, ...(value('public-host') ? { publicHost: value('public-host') as string } : {}) }
  : {};
const positional = (): string[] => args.filter((a, i) => !a.startsWith('--') && !VALUED.has(args[i - 1] ?? ''));

/** Sets the prediction and interpolation strategies and input policy the command line asked for, before any client joins. Returns their names. */
function configure(stack: Stack): { prediction: string; inputPolicy: string; interpolation: string } {
  const prediction = value('prediction');
  if (prediction) {
    if (!isPredictionStrategy(prediction)) throw new Error(`--prediction is one of ${PREDICTION_STRATEGY_NAMES.join(', ')}`);
    stack.lab.execute(`predict all ${prediction}`);
  }
  const policy = value('input-policy');
  if (policy) {
    if (!(INPUT_POLICIES as readonly string[]).includes(policy)) throw new Error(`--input-policy is one of ${INPUT_POLICIES.join(', ')}`);
    stack.lab.setInputPolicy(policy as InputPolicy);
  }
  const compensation = value('compensation');
  if (compensation) stack.lab.setCompensation(compensation);
  const interpolation = value('interpolation');
  if (interpolation) {
    if (!isInterpolationStrategy(interpolation)) throw new Error(`--interpolation is one of ${INTERPOLATION_STRATEGY_NAMES.join(', ')}`);
    stack.lab.execute(`interp all ${interpolation}`);
  }
  const chosen = { prediction: stack.lab.prediction.p1, inputPolicy: stack.lab.inputPolicy, interpolation: stack.lab.interpolation.p1 };
  Object.assign(stack.environment, chosen, { compensation: stack.lab.compensation });
  return chosen;
}

function launch(stack: Stack, headless: boolean): LabBrowser {
  return openBrowser(`${stack.hubUrl}viewer.html`, { headless, softwareGl: flag('software-gl') });
}

function describeEnvironment(stack: Stack, seed: number, mode: string): void {
  const git = (...a: string[]): string => {
    try {
      return execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  };
  Object.assign(stack.environment, {
    viewport: `${VIEWPORT.width}x${VIEWPORT.height} window, split view of 4 clients`,
    commit: `${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain', '--', 'src', 'multiplayer') ? ' + uncommitted game changes' : ''}`,
    os: `${osType()} ${release()}`,
    node: process.version,
    seed: String(seed),
    mode,
    lives: flag('mortal') ? 'ordinary' : 'topped up so every ship keeps flying',
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const WARMUP_MS = 12_000;

/** Waits until all four clients are flying in one round and reporting measurements. */
async function waitForFlight(stack: Stack, timeoutMs = 60_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const flying = (['p1', 'p2', 'p3', 'p4'] as const).every((p) => {
      const d = stack.lab.diagnostics(p);
      return d.connected && d.fps > 0 && d.snapshotAgeMs > 0;
    });
    if (flying) return;
    await sleep(250);
  }
  const seen = (['p1', 'p2', 'p3', 'p4'] as const)
    .map((p) => {
      const d = stack.lab.diagnostics(p);
      return `${p} ${d.connected ? 'connected' : 'not connected'}, ${d.fps} fps, snapshot age ${d.snapshotAgeMs} ms`;
    })
    .join('; ');
  throw new FlightError(`the four clients did not all get flying within ${timeoutMs / 1000} s (${seen})`);
}

/** A browser that never got going: worth starting again, unlike a failure during the tour. */
class FlightError extends Error {}

async function runTours(names: string[]): Promise<void> {
  const { tours } = loadScenarios(root);
  // Outside the packet lab, "all" means the tours that can run here.
  const runnable = [...tours.keys()].filter((name) => PACKET || tours.get(name)?.requires !== 'packet');
  const selected = names.length && !names.includes('all') ? names : runnable;
  for (const name of selected) {
    if (!tours.has(name)) throw new Error(`no tour "${name}" (${runnable.join(', ')})`);
    if (!runnable.includes(name)) throw new Error(`tour "${name}" impairs real packets: run it with npm run lab:packet`);
  }
  for (const name of selected) {
    const tour = tours.get(name)!;
    for (let attempt = 1; ; attempt++) {
      try {
        await runTour(tour);
        break;
      } catch (error) {
        // A shown Chrome window started from WSL now and then never draws a frame. Start again from nothing: the same stack
        // would still hold the first browser's seats.
        if (!(error instanceof FlightError) || attempt >= 3) throw error;
        console.log(`${(error as Error).message}: starting ${tour.name} again (attempt ${attempt + 1} of 3)`);
      }
    }
  }
}

async function runTour(tour: Tour): Promise<void> {
  // A fresh server, network and browser for each, so one tour cannot colour the next.
  const server = serverChoice();
  // Straight to the server for packet-layer tours: no relay to hide the congested socket from it.
  const direct = PACKET && !flag('proxied') && tour.requires === 'packet';
  const stack = await startStack({ root, seed: tour.seed, mode: tour.mode, ...(tour.arena ? { arena: tour.arena } : {}), ...(tour.bot ? { bot: tour.bot } : {}), mortal: flag('mortal'), log: (line) => console.log(line), ...packetOptions, ...server, direct });
  let browser: LabBrowser | null = null;
  try {
    describeEnvironment(stack, tour.seed, tour.mode);
    const { prediction, inputPolicy, interpolation } = configure(stack);
    // Headless Chrome under Windows stalls every page at once, for 0.2–1.4 s at a time (seen in both labs); a shown window does
    // not. The packet lab measures with windows unless told otherwise, so its reports are of the network.
    browser = launch(stack, PACKET ? flag('headless') : !flag('headed'));
    await waitForFlight(stack);
    // Let a new browser finish starting up (shaders, caches, its own housekeeping) before anything is measured.
    await sleep(WARMUP_MS);
    await stack.lab.startTour(tour);
    const suffix = `-${server.outbound}${server.deflate ? '' : '-nodeflate'}${PACKET && !direct && tour.requires === 'packet' ? '-proxied' : ''}`;
    console.log(`report: ${stack.writeReport(`${tour.name}-${prediction}-${inputPolicy}-${interpolation}${stack.lab.compensation === compensationName(DEFAULT_LAG_COMPENSATION) ? '' : `-${stack.lab.compensation.replaceAll(':', '_')}`}${suffix}`)}`);
  } finally {
    stack.lab.dispose();
    await browser?.close();
    await stack.close();
  }
}

async function interactive(): Promise<void> {
  const seed = Number(value('seed') ?? 1);
  const mode = value('mode') === 'versus' ? 'versus' : 'coop';
  const prompt = createInterface({ input: process.stdin, output: process.stdout, prompt: 'lab> ' });
  // Run without a terminal (stdin closed), the lab still logs and is driven through the console page or POST /cmd.
  let typing = !!process.stdin.isTTY;
  prompt.on('close', () => (typing = false));
  const print = (line: string): void => {
    if (!typing) return void process.stdout.write(`${line}\n`);
    process.stdout.write(`\r\x1b[K${line}\n`);
    prompt.prompt(true);
  };
  const stack = await startStack({ root, seed, mode, mortal: flag('mortal'), hubPort: Number(value('port') ?? 8899), proxyPort: Number(value('proxy-port') ?? 9101), log: print, ...packetOptions, ...serverChoice(), direct: PACKET && flag('direct') });
  describeEnvironment(stack, seed, mode);
  configure(stack);
  print(`Lab console: ${stack.hubUrl}`);
  print(`Player ports: ${(['p1', 'p2', 'p3', 'p4'] as const).map((p) => `${p}=${new URL(stack.network.url(p)).port}`).join('  ')}`);
  print('Type help for commands.');

  let browser: LabBrowser | null = null;
  let closing = false;
  const quit = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    stack.lab.dispose();
    prompt.close();
    await browser?.close().catch(() => undefined);
    await stack.close();
    process.exit(0);
  };
  stack.onQuit = () => void quit();
  process.on('SIGINT', () => void quit());
  process.on('SIGTERM', () => void quit());
  prompt.on('SIGINT', () => void quit());
  prompt.on('line', (line) => {
    if (!line.trim()) return prompt.prompt();
    const reply = stack.lab.execute(line);
    if (reply === 'quit') return void quit();
    print(reply);
  });

  if (!flag('no-browser')) {
    browser = launch(stack, flag('headless'));
    browser.process.on('exit', () => void quit());
  }
  const tour = value('tour');
  if (tour) {
    await waitForFlight(stack, 10 * 60_000);
    print(stack.lab.execute(`tour run ${tour}`));
  }
}

async function main(): Promise<void> {
  if (flag('help')) {
    console.log(HELP);
  } else if (flag('compare')) {
    const [a, b] = args.slice(args.indexOf('--compare') + 1);
    if (!a || !b) throw new Error('--compare before.json after.json');
    const read = (path: string): Report => JSON.parse(readFileSync(resolve(path), 'utf8')) as Report;
    console.log(compareMarkdown(read(a), read(b)));
  } else {
    if (!existsSync(join(root, 'dist-lab', 'web', 'viewer.html'))) throw new Error('the lab pages are not built: npm run lab:build');
    if (flag('run-tours')) await runTours(positional());
    else await interactive();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
