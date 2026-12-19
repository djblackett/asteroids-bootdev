/** Scripted condition tours: loading, checking and running the files in lab/scenarios. */
import type { RoomMode } from '../../src/net/protocol';
import { parseCommand, type Command } from '../shared/commands';
import type { Clock } from './shaper';

/** A preset is the setting words of a `net` command, for both directions or each. */
export type Presets = Record<string, { note?: string; both?: string; up?: string; down?: string }>;

export interface TourStep {
  title: string;
  seconds: number;
  /** Commands applied, on a clean network, when the step starts. */
  set?: string[];
  /** Commands run `at` seconds into the step. */
  events?: Array<{ at: number; do: string }>;
  /** Seconds at the start of the step left out of the measurements (default: the tour's). */
  settleSeconds?: number;
}

export interface Tour {
  name: string;
  title: string;
  description: string;
  seed: number;
  mode: RoomMode;
  settleSeconds: number;
  steps: TourStep[];
  /** `empty`: no asteroids, UFOs or pickups, only the ships and what they fire (a duel; docs/multiplayer-combat.md). */
  arena?: 'empty';
  /** Which autopilot flies the pages: `explorer` (default, lab/web/bot.ts) or `duellist` (lab/web/duellist.ts). */
  bot?: 'explorer' | 'duellist';
  /** `packet`: only the packet lab can run it. */
  requires?: 'packet';
  /** For a tour made from a file with variants: the file's name, and the layer this one impairs. */
  family?: string;
  variant?: Variant;
}

/**
 * The layers one tour file can be run at, to compare the same configured conditions at each. In its commands `{layer}` becomes
 * the layer and `{outage}` becomes `blackout` (packet) or `stall` (the others). What a layer cannot do is left out, and said so in
 * the step's conditions: the stream layer has no loss, and only the packet layer has loss bursts.
 */
export const VARIANTS = ['packet', 'message', 'stream'] as const;
export type Variant = (typeof VARIANTS)[number];

export function variantLine(line: string, variant: Variant): string | null {
  let words = line.replaceAll('{layer}', variant).replaceAll('{outage}', variant === 'packet' ? 'blackout' : 'stall').split(/\s+/);
  if (words[0] !== 'net') return words.join(' ');
  if (variant === 'stream') words = words.filter((w) => !w.startsWith('loss=') && !w.startsWith('burst='));
  if (variant === 'message') words = words.filter((w) => !w.startsWith('burst='));
  // Nothing left to set (a loss-only line at the stream layer).
  return words.some((w) => w.includes('=')) ? words.join(' ') : null;
}

const STEP_COMMANDS = new Set<Command['type']>(['net', 'preset', 'stall', 'blackout', 'drop', 'clear', 'mark', 'predict', 'inputs', 'interp', 'compensate']);

/** A `preset` command as the `net` commands it stands for. It replaces the targets' message-layer settings. */
export function expandPreset(command: Extract<Command, { type: 'preset' }>, presets: Presets): Command[] {
  const preset = presets[command.name];
  if (!preset) throw new Error(`no preset "${command.name}" (${Object.keys(presets).join(', ')})`);
  const targets = command.targets.join(',');
  const lines = [`net ${targets} latency=0 jitter=0 loss=0 bw=0`];
  if (preset.both) lines.push(`net ${targets} ${preset.both}`);
  if (preset.up) lines.push(`net ${targets} up ${preset.up}`);
  if (preset.down) lines.push(`net ${targets} down ${preset.down}`);
  return lines.map((line) => {
    const parsed = parseCommand(line);
    if (!parsed.ok) throw new Error(`preset "${command.name}": ${parsed.error}`);
    return parsed.command;
  });
}

/** A tour file as the tours it makes: itself, or one per variant (`<name>-<variant>`). */
export function loadTours(json: unknown, presets: Presets): Tour[] {
  const t = json as Partial<Tour> & { variants?: unknown };
  if (t && t.variants !== undefined) {
    const variants = t.variants;
    if (!Array.isArray(variants) || variants.length === 0 || !variants.every((v) => (VARIANTS as readonly string[]).includes(v as string))) {
      throw new Error(`tour ${t.name ?? '?'}: variants are some of ${VARIANTS.join(', ')}`);
    }
    return (variants as Variant[]).map((variant) => {
      const steps = (t.steps ?? []).map((step) => ({
        ...step,
        set: step.set?.map((line) => variantLine(line, variant)).filter((line): line is string => line !== null),
        events: step.events?.map((e) => ({ ...e, do: variantLine(e.do, variant) })).filter((e): e is { at: number; do: string } => e.do !== null),
      }));
      const tour = loadTour({ ...t, variants: undefined, name: `${t.name}-${variant}`, title: `${t.title ?? t.name} (${variant} layer)`, steps }, presets);
      return { ...tour, family: t.name as string, variant, ...(variant === 'packet' ? { requires: 'packet' as const } : {}) };
    });
  }
  return [loadTour(json, presets)];
}

/** Checks a whole tour before any of it runs. Throws with the file's own words. */
export function loadTour(json: unknown, presets: Presets): Tour {
  const t = json as Partial<Tour>;
  const fail = (why: string): never => {
    throw new Error(`tour ${t?.name ?? '?'}: ${why}`);
  };
  if (!t || typeof t.name !== 'string' || !/^[a-z0-9-]+$/.test(t.name)) fail('name must be lower-case words');
  if (!Array.isArray(t.steps) || t.steps.length === 0) fail('no steps');
  const check = (line: string): void => {
    const parsed = parseCommand(line);
    if (!parsed.ok) fail(`"${line}": ${parsed.error}`);
    else if (!STEP_COMMANDS.has(parsed.command.type)) fail(`"${line}": only network, prediction, interpolation and mark commands belong in a tour`);
    else if (parsed.command.type === 'preset') expandPreset(parsed.command, presets);
  };
  for (const step of t.steps as TourStep[]) {
    if (typeof step.title !== 'string' || !(step.seconds > 0)) fail('every step needs a title and seconds');
    step.set?.forEach(check);
    for (const e of step.events ?? []) {
      if (!(e.at >= 0 && e.at < step.seconds)) fail(`"${e.do}" at ${e.at} s is outside its step`);
      check(e.do);
    }
  }
  return {
    name: t.name as string,
    title: t.title ?? (t.name as string),
    description: t.description ?? '',
    seed: t.seed ?? 1,
    mode: t.mode === 'versus' ? 'versus' : 'coop',
    settleSeconds: t.settleSeconds ?? 2,
    steps: t.steps as TourStep[],
    ...(t.requires === 'packet' ? { requires: 'packet' as const } : {}),
    ...(t.arena === 'empty' ? { arena: 'empty' as const } : {}),
    ...(t.bot === 'duellist' ? { bot: 'duellist' as const } : {}),
  };
}

export interface TourHooks {
  stepStarted(step: TourStep, index: number): void;
  run(line: string): void;
  finished(completed: boolean): void;
}

export class TourRunner {
  private timers: unknown[] = [];
  tour: Tour | null = null;
  index = 0;
  private stepStartedAt = 0;

  constructor(
    private readonly hooks: TourHooks,
    private readonly clock: Clock,
  ) {}

  get secondsLeft(): number {
    const step = this.tour?.steps[this.index];
    return step ? Math.max(0, step.seconds - (this.clock.now() - this.stepStartedAt) / 1000) : 0;
  }

  start(tour: Tour): void {
    this.stop();
    this.tour = tour;
    this.enter(0);
  }

  stop(): void {
    if (!this.tour) return;
    this.cancel();
    this.tour = null;
    this.hooks.finished(false);
  }

  private enter(index: number): void {
    this.cancel();
    const step = this.tour?.steps[index];
    if (!step) {
      this.tour = null;
      this.hooks.finished(true);
      return;
    }
    this.index = index;
    this.stepStartedAt = this.clock.now();
    this.hooks.stepStarted(step, index);
    for (const e of step.events ?? []) this.timers.push(this.clock.setTimeout(() => this.hooks.run(e.do), e.at * 1000));
    this.timers.push(this.clock.setTimeout(() => this.enter(index + 1), step.seconds * 1000));
  }

  private cancel(): void {
    for (const t of this.timers) this.clock.clearTimeout(t);
    this.timers = [];
  }
}
