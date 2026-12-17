/** Collects what was measured while each set of conditions was in force, and writes the report. */
import { PLAYERS, type PlayerKey } from '../shared/conditions';
import { emptySample, stats, type ClientSample } from '../shared/measure';

/** A frame longer than this missed at least one 60 Hz refresh by a clear margin. */
export const LONG_FRAME_MS = 25;
/** A step is flagged when the lab's own process froze this long, or the server ran this slowly: its numbers describe the host. */
export const HOST_STALL_MS = 100;
export const MIN_TICK_HZ = 58;

export interface HostReport {
  serverTickHz: number | null;
  worstStallMs: number;
  /** How many half-second intervals contained a stall of `HOST_STALL_MS` or more. */
  stalls: number;
  disturbed: boolean;
}

interface PlayerTotals {
  samples: ClientSample;
  rtt: number[];
  upBytes: number;
  downBytes: number;
  dropped: number;
  serverQueue: number[];
  starvedTicks: number;
  ticks: number;
  events: string[];
}

interface Segment {
  title: string;
  conditions: string;
  startedAt: number;
  settleMs: number;
  endedAt: number | null;
  players: Record<PlayerKey, PlayerTotals>;
  host: { ticks: number; seconds: number; worstStallMs: number; stalls: number };
}

const totals = (): PlayerTotals => ({
  samples: emptySample(),
  rtt: [],
  upBytes: 0,
  downBytes: 0,
  dropped: 0,
  serverQueue: [],
  starvedTicks: 0,
  ticks: 0,
  events: [],
});

export interface PlayerReport {
  measuredFrames: number;
  fps: number | null;
  frameP95Ms: number | null;
  frameMaxMs: number | null;
  longFramePct: number | null;
  snapshotAgeP50Ms: number | null;
  snapshotAgeP95Ms: number | null;
  snapshotGapP95Ms: number | null;
  snapshotsPerSecond: number | null;
  bufferP50Ms: number | null;
  starvedPct: number | null;
  predictionErrorP95Px: number | null;
  predictionErrorMaxPx: number | null;
  reconcileP95Px: number | null;
  reconcileMaxPx: number | null;
  correctionsPerMin: number | null;
  correctionP95Px: number | null;
  correctionMaxPx: number | null;
  snaps: number;
  snapMaxPx: number | null;
  /** Share of flying frames with the controls held, and the longest hold (ms). */
  heldPct: number | null;
  holdMaxMs: number | null;
  ownJumpsPerMin: number | null;
  remoteJumpsPerMin: number | null;
  worldJumpsPerMin: number | null;
  shotJumpsPerMin: number | null;
  /** Remote entities (docs/multiplayer-interpolation.md): how far behind the server's clock they were drawn (ms). */
  renderDelayP50Ms: number | null;
  renderDelayMaxMs: number | null;
  /** Drawn frames past the newest snapshot, and with something held beyond its extrapolation bound (%), and the longest such spell. */
  underrunPct: number | null;
  holdingPct: number | null;
  underrunMaxMs: number | null;
  /** Remote ships and asteroids against the server at the drawn tick (px). */
  remoteErrorP95Px: number | null;
  remoteErrorMaxPx: number | null;
  worldErrorP95Px: number | null;
  worldErrorMaxPx: number | null;
  /** After an underrun, until everything was back within reach of the truth (ms; 5000 if never). */
  recoveryMaxMs: number | null;
  jumpMaxPx: number | null;
  rttMeanMs: number | null;
  downKbps: number | null;
  upKbps: number | null;
  messagesDropped: number;
  serverQueueMean: number | null;
  serverQueueMax: number | null;
  serverStarvedPct: number | null;
  events: string[];
}

export interface StepReport {
  title: string;
  conditions: string;
  seconds: number;
  measuredSeconds: number;
  host: HostReport;
  players: Record<PlayerKey, PlayerReport>;
}

export interface Report {
  name: string;
  createdAt: string;
  environment: Record<string, string>;
  steps: StepReport[];
}

const round = (v: number | null | undefined, places = 1): number | null => (v === null || v === undefined ? null : Math.round(v * 10 ** places) / 10 ** places);

export class Recorder {
  private segments: Segment[] = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Starts a new segment. The first `settleSeconds` of it are not measured (the previous conditions are still draining). */
  begin(title: string, conditions: string, settleSeconds: number): void {
    this.end();
    this.segments.push({
      title,
      conditions,
      startedAt: this.now(),
      settleMs: settleSeconds * 1000,
      endedAt: null,
      players: { p1: totals(), p2: totals(), p3: totals(), p4: totals() },
      host: { ticks: 0, seconds: 0, worstStallMs: 0, stalls: 0 },
    });
  }

  end(): void {
    const current = this.segments[this.segments.length - 1];
    if (current && current.endedAt === null) current.endedAt = this.now();
  }

  reset(): void {
    this.segments = [];
  }

  /** How the machine itself did over the last `seconds`. */
  addHost(ticks: number, seconds: number, worstStallMs: number): void {
    const s = this.segments[this.segments.length - 1];
    if (!s || s.endedAt !== null || this.now() - s.startedAt < s.settleMs) return;
    s.host.ticks += ticks;
    s.host.seconds += seconds;
    s.host.worstStallMs = Math.max(s.host.worstStallMs, worstStallMs);
    if (worstStallMs >= HOST_STALL_MS) s.host.stalls++;
  }

  /** The segment being measured, or null while it settles. */
  private measuring(player: PlayerKey): PlayerTotals | null {
    const s = this.segments[this.segments.length - 1];
    if (!s || s.endedAt !== null || this.now() - s.startedAt < s.settleMs) return null;
    return s.players[player];
  }

  addSample(player: PlayerKey, sample: ClientSample): void {
    const into = this.measuring(player);
    if (!into) return;
    const to = into.samples;
    for (const key of ['frameMs', 'snapshotAgeMs', 'bufferMs', 'predictionErrorPx', 'reconcilePx', 'correctionPx', 'snapPx', 'holdMs', 'ownJumpsPx', 'remoteJumpsPx', 'worldJumpsPx', 'shotJumpsPx', 'snapshotGapMs', 'renderDelayMs', 'underrunMs', 'remoteErrorPx', 'worldErrorPx', 'recoveryMs'] as const) {
      for (const v of sample[key] ?? []) to[key].push(v);
    }
    to.drawnFrames += sample.drawnFrames ?? 0;
    to.underrunFrames += sample.underrunFrames ?? 0;
    to.holdingFrames += sample.holdingFrames ?? 0;
    to.snapshots += sample.snapshots;
    to.flyingFrames += sample.flyingFrames ?? 0;
    to.heldFrames += sample.heldFrames ?? 0;
    if (sample.rttMs !== null) into.rtt.push(sample.rttMs);
  }

  addTraffic(player: PlayerKey, upBytes: number, downBytes: number, dropped: number): void {
    const into = this.measuring(player);
    if (!into) return;
    into.upBytes += upBytes;
    into.downBytes += downBytes;
    into.dropped += dropped;
  }

  addServerTick(player: PlayerKey, queued: number, starved: boolean): void {
    const into = this.measuring(player);
    if (!into) return;
    into.ticks++;
    into.serverQueue.push(queued);
    if (starved) into.starvedTicks++;
  }

  /** Disconnects, reconnects, kicks: kept even while settling. */
  addEvent(player: PlayerKey, text: string): void {
    const s = this.segments[this.segments.length - 1];
    if (s && s.endedAt === null) s.players[player].events.push(`${((this.now() - s.startedAt) / 1000).toFixed(1)}s ${text}`);
  }

  report(name: string, environment: Record<string, string>, createdAt = new Date().toISOString()): Report {
    const steps = this.segments.map((segment): StepReport => {
      const end = segment.endedAt ?? this.now();
      const measuredSeconds = Math.max(0, (end - segment.startedAt - segment.settleMs) / 1000);
      const per = (n: number, unit = 1): number | null => (measuredSeconds > 0 ? (n / measuredSeconds) * unit : null);
      const players = {} as Record<PlayerKey, PlayerReport>;
      for (const key of PLAYERS) {
        const t = segment.players[key];
        const s = t.samples;
        const frame = stats(s.frameMs);
        const frameSum = frame ? frame.mean * frame.n : 0;
        const age = stats(s.snapshotAgeMs);
        const pred = stats(s.predictionErrorPx);
        const rec = stats(s.reconcilePx);
        // Jumps are rated per minute of drawing, so a client that was disconnected for half the step is not flattered.
        const drawnMinutes = frameSum / 60000;
        const rate = (list: number[]): number | null => (drawnMinutes > 0 ? list.length / drawnMinutes : null);
        const jumps = [...s.ownJumpsPx, ...s.remoteJumpsPx, ...s.worldJumpsPx, ...s.shotJumpsPx];
        const delay = stats(s.renderDelayMs);
        const remoteError = stats(s.remoteErrorPx);
        const worldError = stats(s.worldErrorPx);
        const largest = (list: number[]): number | null => (list.length ? Math.max(...list) : drawnMinutes > 0 ? 0 : null);
        const share = (list: number[], test: (v: number) => boolean): number | null => (list.length ? (100 * list.filter(test).length) / list.length : null);
        players[key] = {
          measuredFrames: s.frameMs.length,
          fps: round(frame ? 1000 / frame.mean : null),
          frameP95Ms: round(frame?.p95),
          frameMaxMs: round(frame?.max),
          longFramePct: round(share(s.frameMs, (v) => v > LONG_FRAME_MS), 2),
          snapshotAgeP50Ms: round(age?.p50),
          snapshotAgeP95Ms: round(age?.p95),
          snapshotGapP95Ms: round(stats(s.snapshotGapMs)?.p95),
          snapshotsPerSecond: round(per(s.snapshots)),
          bufferP50Ms: round(stats(s.bufferMs)?.p50),
          starvedPct: round(share(s.bufferMs, (v) => v < 0), 2),
          predictionErrorP95Px: round(pred?.p95, 2),
          predictionErrorMaxPx: round(pred?.max, 2),
          reconcileP95Px: round(rec?.p95, 2),
          reconcileMaxPx: round(rec?.max, 2),
          correctionsPerMin: round(rate(s.correctionPx)),
          correctionP95Px: round(stats(s.correctionPx)?.p95),
          correctionMaxPx: round(s.correctionPx.length ? Math.max(...s.correctionPx) : drawnMinutes > 0 ? 0 : null),
          snaps: s.snapPx.length,
          snapMaxPx: round(s.snapPx.length ? Math.max(...s.snapPx) : drawnMinutes > 0 ? 0 : null),
          heldPct: round(s.flyingFrames ? (100 * s.heldFrames) / s.flyingFrames : null),
          holdMaxMs: s.holdMs.length ? Math.round(Math.max(...s.holdMs)) : drawnMinutes > 0 ? 0 : null,
          ownJumpsPerMin: round(rate(s.ownJumpsPx)),
          remoteJumpsPerMin: round(rate(s.remoteJumpsPx)),
          worldJumpsPerMin: round(rate(s.worldJumpsPx)),
          shotJumpsPerMin: round(rate(s.shotJumpsPx)),
          renderDelayP50Ms: round(delay?.p50),
          renderDelayMaxMs: round(delay?.max),
          underrunPct: round(s.drawnFrames ? (100 * s.underrunFrames) / s.drawnFrames : null, 2),
          holdingPct: round(s.drawnFrames ? (100 * s.holdingFrames) / s.drawnFrames : null, 2),
          underrunMaxMs: round(largest(s.underrunMs)),
          remoteErrorP95Px: round(remoteError?.p95, 1),
          remoteErrorMaxPx: round(remoteError?.max, 1),
          worldErrorP95Px: round(worldError?.p95, 1),
          worldErrorMaxPx: round(worldError?.max, 1),
          recoveryMaxMs: round(largest(s.recoveryMs)),
          jumpMaxPx: round(jumps.length ? Math.max(...jumps) : drawnMinutes > 0 ? 0 : null),
          rttMeanMs: round(stats(t.rtt)?.mean),
          downKbps: round(per(t.downBytes, 8 / 1000)),
          upKbps: round(per(t.upBytes, 8 / 1000)),
          messagesDropped: t.dropped,
          serverQueueMean: round(stats(t.serverQueue)?.mean, 2),
          serverQueueMax: stats(t.serverQueue)?.max ?? null,
          serverStarvedPct: round(t.ticks ? (100 * t.starvedTicks) / t.ticks : null, 2),
          events: t.events,
        };
      }
      const h = segment.host;
      const serverTickHz = round(h.seconds > 0 ? h.ticks / h.seconds : null);
      const host: HostReport = {
        serverTickHz,
        worstStallMs: Math.round(h.worstStallMs),
        stalls: h.stalls,
        disturbed: h.stalls > 0 || (serverTickHz !== null && serverTickHz < MIN_TICK_HZ),
      };
      return { host, title: segment.title, conditions: segment.conditions, seconds: round((end - segment.startedAt) / 1000)!, measuredSeconds: round(measuredSeconds)!, players };
    });
    return { name, createdAt, environment, steps };
  }
}

const COLUMNS: Array<[keyof PlayerReport, string]> = [
  ['fps', 'fps'],
  ['frameP95Ms', 'frame p95 ms'],
  ['snapshotAgeP50Ms', 'snap age p50 ms'],
  ['snapshotAgeP95Ms', 'snap age p95 ms'],
  ['starvedPct', 'buffer starved %'],
  ['predictionErrorP95Px', 'pred err p95 px'],
  ['correctionsPerMin', 'corrections /min'],
  ['correctionMaxPx', 'correction max px'],
  ['snaps', 'snaps'],
  ['snapMaxPx', 'snap max px'],
  ['heldPct', 'held %'],
  ['holdMaxMs', 'longest hold ms'],
  ['ownJumpsPerMin', 'own jumps /min'],
  ['remoteJumpsPerMin', 'remote jumps /min'],
  ['worldJumpsPerMin', 'world jumps /min'],
  ['shotJumpsPerMin', 'shot jumps /min'],
  ['renderDelayP50Ms', 'others drawn p50 ms'],
  ['renderDelayMaxMs', 'others drawn max ms'],
  ['underrunPct', 'underrun %'],
  ['underrunMaxMs', 'longest underrun ms'],
  ['holdingPct', 'held past bound %'],
  ['remoteErrorP95Px', 'remote err p95 px'],
  ['remoteErrorMaxPx', 'remote err max px'],
  ['worldErrorP95Px', 'asteroid err p95 px'],
  ['worldErrorMaxPx', 'asteroid err max px'],
  ['recoveryMaxMs', 'recovery max ms'],
  ['rttMeanMs', 'rtt ms'],
  ['downKbps', 'down kbit/s'],
  ['upKbps', 'up kbit/s'],
  ['serverQueueMax', 'input queue max'],
  ['serverStarvedPct', 'server starved %'],
];

const cell = (v: unknown): string => (v === null || v === undefined ? '-' : String(v));

export function reportMarkdown(report: Report): string {
  const lines = [`# Network lab report: ${report.name}`, '', `Created ${report.createdAt}.`, ''];
  for (const [k, v] of Object.entries(report.environment)) lines.push(`- ${k}: ${v}`);
  const disturbed = report.steps.filter((s) => s.host.disturbed).length;
  if (disturbed) {
    lines.push('', `**${disturbed} of ${report.steps.length} steps are marked DISTURBED: the machine running the lab stalled, so those numbers describe the machine as much as the netcode. Close other heavy programs and run again before using them as a baseline.**`);
  }
  for (const step of report.steps) {
    const h = step.host;
    lines.push('', `## ${step.title}${h.disturbed ? ' (DISTURBED)' : ''}`, '', `Conditions: ${step.conditions}. ${step.measuredSeconds} s measured of ${step.seconds} s.`);
    lines.push(`Host: server ${cell(h.serverTickHz)} Hz, worst stall ${h.worstStallMs} ms, ${h.stalls} stalls of ${HOST_STALL_MS} ms or more.`, '');
    lines.push(`| player | ${COLUMNS.map((c) => c[1]).join(' | ')} |`, `|---|${COLUMNS.map(() => '---:').join('|')}|`);
    for (const key of PLAYERS) lines.push(`| ${key} | ${COLUMNS.map((c) => cell(step.players[key][c[0]])).join(' | ')} |`);
    const events = PLAYERS.flatMap((key) => step.players[key].events.map((e) => `- ${key} ${e}`));
    if (events.length) lines.push('', ...events);
  }
  return `${lines.join('\n')}\n`;
}

/** Side by side: every metric of two runs of the same tour, for judging a change to the netcode. */
export function compareMarkdown(before: Report, after: Report): string {
  const lines = [`# ${before.name}: ${before.createdAt} → ${after.createdAt}`];
  for (const step of before.steps) {
    const other = after.steps.find((s) => s.title === step.title);
    if (!other) continue;
    lines.push('', `## ${step.title}${step.host.disturbed || other.host.disturbed ? ' (DISTURBED host: compare with care)' : ''}`, '', `| player | ${COLUMNS.map((c) => c[1]).join(' | ')} |`, `|---|${COLUMNS.map(() => '---:').join('|')}|`);
    for (const key of PLAYERS) {
      lines.push(`| ${key} | ${COLUMNS.map((c) => `${cell(step.players[key][c[0]])} → ${cell(other.players[key][c[0]])}`).join(' | ')} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
