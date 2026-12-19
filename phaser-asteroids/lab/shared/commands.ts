/**
 * The one command language: the terminal prompt, the console page's command box, `POST /cmd` and the scenario files all use it.
 */
import { PREDICTION_STRATEGY_NAMES, isPredictionStrategy, type PredictionStrategyName } from '../../src/net/client/prediction';
import { INTERPOLATION_STRATEGY_NAMES, isInterpolationStrategy, type InterpolationStrategyName } from '../../src/net/client/interpolation';
import { INPUT_POLICIES, type InputPolicy } from '../../src/net/protocol';
import { parseCompensation } from '../../src/net/server/compensation';
import { PLAYERS, type Direction, type Layer, type Link, type PlayerKey } from './conditions';

export const VIEWS = ['split', 'server', ...PLAYERS] as const;
export type View = (typeof VIEWS)[number];
export const OVERLAYS = ['predicted', 'authoritative', 'rendered', 'interp'] as const;
export type OverlayKind = (typeof OVERLAYS)[number];

export type Command =
  | { type: 'net'; targets: PlayerKey[]; layer: Layer; dirs: Direction[]; patch: Partial<Link> }
  | { type: 'preset'; name: string; targets: PlayerKey[] }
  | { type: 'stall'; targets: PlayerKey[]; seconds: number; dirs: Direction[] }
  | { type: 'blackout'; targets: PlayerKey[]; seconds: number; dirs: Direction[] }
  | { type: 'drop'; targets: PlayerKey[]; seconds: number }
  | { type: 'clear'; targets: PlayerKey[] }
  | { type: 'view'; view: View }
  | { type: 'overlay'; kinds: OverlayKind[]; on: boolean }
  | { type: 'bot'; targets: PlayerKey[]; on: boolean }
  | { type: 'predict'; targets: PlayerKey[]; strategy: PredictionStrategyName }
  | { type: 'inputs'; policy: InputPolicy }
  | { type: 'compensate'; name: string }
  | { type: 'interp'; targets: PlayerKey[]; strategy: InterpolationStrategyName }
  | { type: 'tour'; action: 'list' | 'stop' }
  | { type: 'tour'; action: 'run'; name: string }
  | { type: 'mark'; text: string }
  | { type: 'status' }
  | { type: 'stats' }
  | { type: 'report' }
  | { type: 'help' }
  | { type: 'quit' };

export const HELP = `Targets: all, p1..p4, or a list like p1,p3
  net <target> [up|down] [stream|packet] key=value ...   set conditions (default: both directions, message layer)
        latency=<ms> jitter=<ms> loss=<percent> bw=<kbit/s, or 2m>      0 switches a value off
        burst=<packets>: packet layer only, losses in bursts of that many on average
        packet: real packets on the player's own link (the packet lab only: npm run lab:packet)
  preset <name> <target>        apply a named condition from lab/presets.json
  stall <target> <seconds> [up|down]   hold all traffic, keep the connection open (stream level)
  blackout <target> <seconds> [up|down]   lose every packet, TCP retransmits and backs off (packet lab only)
  drop <target> <seconds>       cut the TCP connection and refuse reconnects for that long
  clear [target]                back to a clean link
  view split|server|p1..p4      what the console page shows
  overlay predicted|authoritative|rendered|interp|all on|off   (interp: how each remote thing is drawn, and the delay)
  bot <target> on|off           off: fly that client yourself (click its view first)
  predict <target> ${PREDICTION_STRATEGY_NAMES.join('|')}   how that client predicts its own ship
  inputs ${INPUT_POLICIES.join('|')}          how the server treats late commands (every room)
  compensate none|rewind:<ms>|laser:<ms>|fade:<ms>:<ms>   ship-versus-ship lag compensation (every room; docs/multiplayer-combat.md)
  interp <target> ${INTERPOLATION_STRATEGY_NAMES.join('|')}   how that client draws everything but its own ship
  tour list | tour run <name> | tour stop
  mark <text>                   note something in the log and report (e.g. an external netem change)
  status | stats | report | help | quit`;

class CommandError extends Error {}

const fail = (message: string): never => {
  throw new CommandError(message);
};

export function parseTargets(text: string | undefined): PlayerKey[] {
  if (!text) return fail('missing target (all, p1..p4)');
  if (text === 'all') return [...PLAYERS];
  const targets = text.split(',').map((t) => (PLAYERS as readonly string[]).includes(t) ? (t as PlayerKey) : fail(`unknown target "${t}"`));
  return [...new Set(targets)];
}

const seconds = (text: string | undefined): number => {
  const n = Number(text);
  return text && Number.isFinite(n) && n > 0 && n <= 600 ? n : fail('seconds must be a number between 0 and 600');
};

const KEYS: Record<string, { field: keyof Link; max: number }> = {
  latency: { field: 'latencyMs', max: 10_000 },
  jitter: { field: 'jitterMs', max: 5_000 },
  loss: { field: 'lossPct', max: 100 },
  burst: { field: 'burst', max: 100 },
  bw: { field: 'bandwidthKbps', max: 1_000_000 },
};

function parseSetting(word: string): [keyof Link, number] {
  const [key = '', raw = ''] = word.split('=');
  const spec = KEYS[key] ?? fail(`unknown setting "${key}" (latency, jitter, loss, burst, bw)`);
  const match = /^(\d+(?:\.\d+)?)(ms|%|k|m)?$/.exec(raw) ?? fail(`bad value in "${word}"`);
  const value = Number(match[1]) * (spec.field === 'bandwidthKbps' && match[2] === 'm' ? 1000 : 1);
  if (value > spec.max) fail(`${key} is at most ${spec.max}`);
  if (spec.field === 'burst' && value < 1) fail('burst is at least 1 (packets)');
  return [spec.field, value];
}

function parseNet(words: string[]): Command {
  const targets = parseTargets(words[0]);
  let layer: Layer = 'message';
  let dirs: Direction[] = ['up', 'down'];
  const patch: Partial<Link> = {};
  for (const word of words.slice(1)) {
    if (word === 'up' || word === 'down') dirs = [word];
    else if (word === 'stream' || word === 'message' || word === 'packet') layer = word;
    else {
      const [field, value] = parseSetting(word);
      patch[field] = value;
    }
  }
  if (Object.keys(patch).length === 0) fail('nothing to set, e.g. net p2 latency=100 loss=2');
  if (layer === 'stream' && patch.lossPct) fail('loss cannot be applied to a TCP stream; use the message layer, or the packet layer (npm run lab:packet) for real packet loss');
  if (layer !== 'packet' && patch.burst !== undefined) fail('burst belongs to the packet layer');
  return { type: 'net', targets, layer, dirs, patch };
}

function parseWords(words: string[]): Command {
  const [verb = '', ...rest] = words;
  switch (verb) {
    case 'net':
      return parseNet(rest);
    case 'preset':
      return { type: 'preset', name: rest[0] ?? fail('which preset?'), targets: parseTargets(rest[1] ?? 'all') };
    case 'stall': {
      const dir = rest[2];
      if (dir !== undefined && dir !== 'up' && dir !== 'down') fail('stall direction is up or down');
      return { type: 'stall', targets: parseTargets(rest[0]), seconds: seconds(rest[1]), dirs: dir ? [dir as Direction] : ['up', 'down'] };
    }
    case 'blackout': {
      const dir = rest[2];
      if (dir !== undefined && dir !== 'up' && dir !== 'down') fail('blackout direction is up or down');
      return { type: 'blackout', targets: parseTargets(rest[0]), seconds: seconds(rest[1]), dirs: dir ? [dir as Direction] : ['up', 'down'] };
    }
    case 'drop':
      return { type: 'drop', targets: parseTargets(rest[0]), seconds: seconds(rest[1]) };
    case 'clear':
      return { type: 'clear', targets: parseTargets(rest[0] ?? 'all') };
    case 'view':
      return (VIEWS as readonly string[]).includes(rest[0] ?? '') ? { type: 'view', view: rest[0] as View } : fail(`view is one of ${VIEWS.join(', ')}`);
    case 'overlay': {
      const [name = '', state = 'on'] = rest;
      if (state !== 'on' && state !== 'off') fail('overlay <kind> on|off');
      if (name === 'off') return { type: 'overlay', kinds: [...OVERLAYS], on: false };
      const kinds = name === 'all' ? [...OVERLAYS] : (OVERLAYS as readonly string[]).includes(name) ? [name as OverlayKind] : fail(`overlay is one of ${OVERLAYS.join(', ')}, all`);
      return { type: 'overlay', kinds, on: state === 'on' };
    }
    case 'bot':
      if (rest[1] !== 'on' && rest[1] !== 'off') fail('bot <target> on|off');
      return { type: 'bot', targets: parseTargets(rest[0]), on: rest[1] === 'on' };
    case 'predict': {
      const strategy = rest[1] ?? '';
      if (!isPredictionStrategy(strategy)) fail(`predict <target> ${PREDICTION_STRATEGY_NAMES.join('|')}`);
      return { type: 'predict', targets: parseTargets(rest[0]), strategy: strategy as PredictionStrategyName };
    }
    case 'interp': {
      const strategy = rest[1] ?? '';
      if (!isInterpolationStrategy(strategy)) fail(`interp <target> ${INTERPOLATION_STRATEGY_NAMES.join('|')}`);
      return { type: 'interp', targets: parseTargets(rest[0]), strategy: strategy as InterpolationStrategyName };
    }
    case 'inputs':
      if (!(INPUT_POLICIES as readonly string[]).includes(rest[0] ?? '')) fail(`inputs ${INPUT_POLICIES.join('|')}`);
      return { type: 'inputs', policy: rest[0] as InputPolicy };
    case 'compensate': {
      const name = rest[0] ?? '';
      try {
        parseCompensation(name);
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
      }
      return { type: 'compensate', name };
    }
    case 'tour':
      if (rest[0] === 'run') return { type: 'tour', action: 'run', name: rest[1] ?? fail('which tour?') };
      if (rest[0] === 'stop' || rest[0] === 'list' || rest[0] === undefined) return { type: 'tour', action: rest[0] ?? 'list' };
      return fail('tour list | tour run <name> | tour stop');
    case 'mark':
      return { type: 'mark', text: rest.join(' ') || fail('mark <text>') };
    case 'status':
    case 'stats':
    case 'report':
    case 'help':
    case 'quit':
      return { type: verb };
    default:
      return fail(`unknown command "${verb}" (try help)`);
  }
}

export function parseCommand(line: string): { ok: true; command: Command } | { ok: false; error: string } {
  const words = line.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { ok: false, error: 'empty command' };
  try {
    return { ok: true, command: parseWords(words) };
  } catch (e) {
    if (e instanceof CommandError) return { ok: false, error: e.message };
    throw e;
  }
}
