/** Collects what was measured while each set of conditions was in force, and writes the report. */
import { PLAYERS, type PlayerKey } from '../shared/conditions';
import { emptySample, stats, type ClientSample } from '../shared/measure';
import type { OutboundStats, OutboundView } from '../../src/net/server/outbound';
import type { LinkDelta } from './packet';

/** A frame longer than this missed at least one 60 Hz refresh by a clear margin. */
export const LONG_FRAME_MS = 25;
/** A step is flagged when the lab's own process froze this long, or the server ran this slowly: its numbers describe the host. */
export const HOST_STALL_MS = 100;
export const MIN_TICK_HZ = 58;
/** The lab sends each page a clock message every 3 server ticks (50 ms), over a channel no impairment touches. */
export const CLOCK_EVERY_TICKS = 3;
export const CLOCK_INTERVAL_MS = (CLOCK_EVERY_TICKS * 1000) / 60;
/**
 * A clock message this much later than its interval means the page, or something on the way to it (the browser, Windows, the
 * packet lab's relay), paused. Shorter than `HOST_STALL_MS`: pauses of about 90 ms were seen to give every client snapshot gaps
 * of 130 ms and underruns of 170 ms on a clean link.
 */
export const CLIENT_PAUSE_MS = 60;
/** A page that drew under this share of a step's frames (at 60 Hz) was not drawing: hidden, minimized or frozen. */
export const IDLE_FRACTION = 0.25;
/**
 * A browser pause (seen as a late lab clock) is left out of the figures rather than spoiling the whole step: the half-second sample
 * it arrived in, the one before (which may hold the pause's own frames) and the ones after it until this many have gone.
 */
export const CENSOR_AFTER_SAMPLES = 2;
/** A step is DISTURBED when more than this share of a page's samples had to be left out. */
export const CENSOR_LIMIT = 0.25;
/**
 * Recovery (docs/multiplayer-congestion.md): a client is fresh again once every snapshot it holds is younger than `FRESH_AGE_MS`
 * (by the server's clock), for `FRESH_HOLD_MS` without a break. A page reports every `SAMPLE_MS`.
 */
export const FRESH_AGE_MS = 300;
export const FRESH_HOLD_MS = 2000;
export const SAMPLE_MS = 500;
/** A step that starts with snapshots this old inherited a backlog from the one before it: it is not an independent measurement. */
export const INHERITED_AGE_MS = 1000;

export interface HostReport {
  serverTickHz: number | null;
  worstStallMs: number;
  /** How many half-second intervals contained a stall of `HOST_STALL_MS` or more. */
  stalls: number;
  /**
   * The browser's side: the longest a page's lab clock arrived late (beyond its `CLOCK_INTERVAL_MS`), and how many such delays
   * reached `CLIENT_PAUSE_MS`. The lab's channel is never impaired, so these are the browser, or something between the lab and it,
   * pausing, not the network. In the packet lab the lab process runs in WSL and cannot see a pause on the Windows side: this is
   * how one shows.
   */
  clientWorstStallMs: number;
  clientStalls: number;
  /**
   * The longest any page said it was hidden, and the players whose page drew under a quarter of the frames the step should have
   * had at 60 Hz (a page still hidden when the step ended cannot say so). Either means the step measured an idle window.
   */
  clientHiddenMs: number;
  clientIdle: PlayerKey[];
  /**
   * The largest share of any page's samples left out because the browser paused or was hidden around them (see
   * `CENSOR_AFTER_SAMPLES`). Within `CENSOR_LIMIT` the rest of the step stands; beyond it the step is DISTURBED.
   */
  clientCensoredPct: number;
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
  /** The packet lab's kernel counters (empty elsewhere). */
  link: LinkTotals;
  combat: CombatCounts;
  shotIds: ShotIds;
  /** The server's outbound queue for this player (docs/multiplayer-congestion.md). */
  out: OutTotals;
  /** Snapshot age over the step, a sample at a time (the largest age in each), for recovery. */
  age: AgeTrack;
  /** The latest sample, held until the next shows the browser did not pause around it. */
  pending: ClientSample | null;
  censorLeft: number;
  censoredSamples: number;
  seenSamples: number;
}

/** What a player fired and hit, by the server's events, and how many of their shots their own page drew hitting. */
export interface CombatCounts {
  shots: number;
  shotHits: number;
  lasers: number;
  laserHits: number;
  /** Hits by others' shots and beams on this player. */
  taken: number;
  drawnShots: number;
  seenHits: number;
}

const combatCounts = (): CombatCounts => ({ shots: 0, shotHits: 0, lasers: 0, laserHits: 0, taken: 0, drawnShots: 0, seenHits: 0 });

const freshShotIds = (): Record<PlayerKey, { seen: Set<string>; hit: Set<string> }> => ({
  p1: { seen: new Set(), hit: new Set() },
  p2: { seen: new Set(), hit: new Set() },
  p3: { seen: new Set(), hit: new Set() },
  p4: { seen: new Set(), hit: new Set() },
});

/** Shot by shot: the projectiles a player's page drew hitting and the ones the server counted, as `round:id`. */
interface ShotIds {
  seen: string[];
  hit: string[];
}

interface LinkTotals {
  readings: number;
  upPackets: number;
  upDrops: number;
  downPackets: number;
  downDrops: number;
  upSegments: number;
  upRetrans: number;
  downSegments: number;
  downRetrans: number;
  rttMs: number[];
  rtoMaxMs: number;
  backoffReadings: number;
  upWireBytes: number;
  downWireBytes: number;
  sendQMax: number;
  notsentMax: number;
  backlogMax: number;
}

interface OutTotals {
  readings: number;
  offered: number;
  sent: number;
  superseded: number;
  probes: number;
  drains: number;
  appBytes: number;
  intervalTicks: number[];
  queueMs: number[];
  inflightMsMax: number;
  bufferedMax: number;
  deliveryKbps: number[];
}

const outTotals = (): OutTotals => ({ readings: 0, offered: 0, sent: 0, superseded: 0, probes: 0, drains: 0, appBytes: 0, intervalTicks: [], queueMs: [], inflightMsMax: 0, bufferedMax: 0, deliveryKbps: [] });

interface AgeTrack {
  first: number | null;
  last: number | null;
  /** When the current fresh spell began (ms since the measured part of the step began), and when one first lasted. */
  freshSince: number | null;
  freshAt: number | null;
}

const linkTotals = (): LinkTotals => ({
  readings: 0,
  upPackets: 0,
  upDrops: 0,
  downPackets: 0,
  downDrops: 0,
  upSegments: 0,
  upRetrans: 0,
  downSegments: 0,
  downRetrans: 0,
  rttMs: [],
  rtoMaxMs: 0,
  backoffReadings: 0,
  upWireBytes: 0,
  downWireBytes: 0,
  sendQMax: 0,
  notsentMax: 0,
  backlogMax: 0,
});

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
  link: linkTotals(),
  combat: combatCounts(),
  shotIds: { seen: [], hit: [] },
  out: outTotals(),
  age: { first: null, last: null, freshSince: null, freshAt: null },
  pending: null,
  censorLeft: 0,
  censoredSamples: 0,
  seenSamples: 0,
});

/** Adds one half-second sample of a page's measurements to a step. (Its lab clock gaps and hidden time are added on arrival.) */
function commit(into: PlayerTotals, sample: ClientSample): void {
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
  // The longest still going at any sample: a floor for events that outlast the step (or whose end was left out).
  to.underrunOpenMs = Math.max(to.underrunOpenMs, sample.underrunOpenMs ?? 0);
  to.holdOpenMs = Math.max(to.holdOpenMs, sample.holdOpenMs ?? 0);
  if (sample.rttMs !== null) into.rtt.push(sample.rttMs);
}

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
  rttP95Ms: number | null;
  /** Observed at the application: time between snapshot arrivals at the client. */
  snapshotGapP99Ms: number | null;
  snapshotGapMaxMs: number | null;
  /**
   * Observed in the kernel (packet lab only; null elsewhere). Packet loss is netem's drops against what it handled; TCP
   * retransmissions are segments sent again against data segments sent, by the client end (up) and the server end (down); TCP rtt
   * is the server end's smoothed round trip, read every two seconds; rto max is the largest retransmission timeout seen.
   */
  linkUpLossPct: number | null;
  linkDownLossPct: number | null;
  tcpRetransUpPct: number | null;
  tcpRetransDownPct: number | null;
  tcpRttP50Ms: number | null;
  tcpRttMaxMs: number | null;
  tcpRtoMaxMs: number | null;
  /** Readings that found a connection in retransmission backoff. */
  tcpBackoffReadings: number | null;
  /**
   * Congestion (docs/multiplayer-congestion.md). Snapshot age: the largest, and the largest in the step's first and last
   * samples (a first one over `INHERITED_AGE_MS` means the step inherited a backlog). Fresh after: from the start of the measured
   * part until snapshots stayed younger than `FRESH_AGE_MS` for `FRESH_HOLD_MS` (the measured length if they never did, with
   * `stillStale`).
   */
  snapshotAgeMaxMs: number | null;
  ageAtStartMs: number | null;
  ageAtEndMs: number | null;
  freshAfterMs: number | null;
  stillStale: boolean;
  /**
   * The server's side: snapshots it wrote to this player per second, the share of those it offered that a newer one replaced
   * unsent, the snapshot interval (ticks; 2 is the full 30 Hz), its queueing estimate, the oldest snapshot out unacknowledged and
   * the most waiting in user space (KiB), the uncompressed payload rate it wrote, probes and drains.
   */
  outSnapshotsPerSec: number | null;
  outSupersededPct: number | null;
  outIntervalP50Ticks: number | null;
  outIntervalMaxTicks: number | null;
  outQueueP95Ms: number | null;
  outInflightMaxMs: number | null;
  outBufferedMaxKiB: number | null;
  outAppKbps: number | null;
  outDeliveryP50Kbps: number | null;
  outDrains: number | null;
  /** The kernel's side (packet lab): the server end's send queue and unsent bytes (KiB), netem's down queue (packets), wire rates. */
  tcpSendQMaxKiB: number | null;
  tcpNotsentMaxKiB: number | null;
  netemBacklogMax: number | null;
  linkDownKbps: number | null;
  linkUpKbps: number | null;
  downKbps: number | null;
  upKbps: number | null;
  messagesDropped: number;
  serverQueueMean: number | null;
  serverQueueMax: number | null;
  serverStarvedPct: number | null;
  /**
   * Combat (versus; docs/multiplayer-combat.md): projectiles and beams fired and the ship hits they scored, by the server; the
   * shots this player's page drew touching another ship; hits taken. A tour that does not fight leaves them at 0.
   */
  shotsFired: number;
  shotHits: number;
  seenShotHits: number;
  lasersFired: number;
  laserHits: number;
  hitsTaken: number;
  /** Server's shot hits against the hits the shooter's screen showed (%; totals, not shot by shot; null with none seen). */
  seenAgreementPct: number | null;
  /**
   * Shot by shot: of the projectiles this player's page drew hitting, the share the server did not count; of those the server
   * counted, the share the page never drew hitting. 0 and 0 is full agreement. Null with none of either.
   */
  seenMissedPct: number | null;
  hitUnseenPct: number | null;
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
  /** Every seen and every counted hit of the tour, by shooter (see `addHitShot`). */
  private allShotIds: Record<PlayerKey, { seen: Set<string>; hit: Set<string> }> = freshShotIds();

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
    if (current && current.endedAt === null) {
      current.endedAt = this.now();
      for (const key of PLAYERS) {
        const t = current.players[key];
        if (t.pending) commit(t, t.pending);
        t.pending = null;
      }
    }
  }

  reset(): void {
    this.segments = [];
    this.allShotIds = freshShotIds();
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
    for (const id of sample.seenHitIds ?? []) this.allShotIds[player].seen.add(id);
    const into = this.measuring(player);
    if (!into) return;
    into.seenSamples++;
    // What a pause says about the browser is always kept; what was measured around it is not.
    for (const v of sample.controlGapMs ?? []) into.samples.controlGapMs.push(v);
    into.samples.hiddenMs += sample.hiddenMs ?? 0;
    into.combat.drawnShots += sample.ownShots ?? 0;
    into.combat.seenHits += sample.seenHits ?? 0;
    into.shotIds.seen.push(...(sample.seenHitIds ?? []));
    const paused = (sample.controlGapMs ?? []).some((gap) => gap - CLOCK_INTERVAL_MS >= CLIENT_PAUSE_MS) || (sample.hiddenMs ?? 0) > 0;
    // A paused page says nothing about the network's freshness either way.
    if (!paused) this.trackAge(into, sample);
    if (paused) {
      if (into.pending) into.censoredSamples++;
      into.pending = null;
      into.censorLeft = CENSOR_AFTER_SAMPLES;
      into.censoredSamples++;
      return;
    }
    if (into.censorLeft > 0) {
      into.censorLeft--;
      into.censoredSamples++;
      return;
    }
    if (into.pending) commit(into, into.pending);
    into.pending = sample;
  }

  /** Snapshot age, sample by sample (a sample with no snapshot age at all, as when disconnected, is stale). */
  private trackAge(into: PlayerTotals, sample: ClientSample): void {
    const s = this.segments[this.segments.length - 1] as Segment;
    const ages = sample.snapshotAgeMs ?? [];
    const age = ages.length ? Math.max(...ages) : Infinity;
    const a = into.age;
    if (Number.isFinite(age)) {
      a.first ??= age;
      a.last = age;
    }
    // The sample covers the half second before it arrived.
    const at = Math.max(0, this.now() - s.startedAt - s.settleMs - SAMPLE_MS);
    if (age < FRESH_AGE_MS) {
      a.freshSince ??= at;
      if (a.freshAt === null && at + SAMPLE_MS - a.freshSince >= FRESH_HOLD_MS) a.freshAt = a.freshSince;
    } else {
      a.freshSince = null;
    }
  }

  /** The server's outbound queue for one player: counters since the last reading, and its state now. */
  addOutbound(player: PlayerKey, delta: OutboundStats, view: OutboundView): void {
    const into = this.measuring(player);
    if (!into) return;
    const o = into.out;
    o.readings++;
    o.offered += delta.offered;
    o.sent += delta.sent;
    o.superseded += delta.superseded;
    o.probes += delta.probes;
    o.drains += delta.drains;
    o.appBytes += delta.snapshotBytes + delta.reliableBytes;
    o.intervalTicks.push(view.intervalTicks);
    if (view.queueMs !== null) o.queueMs.push(view.queueMs);
    if (view.deliveryKbps > 0) o.deliveryKbps.push(view.deliveryKbps);
    o.inflightMsMax = Math.max(o.inflightMsMax, view.inflightMs);
    o.bufferedMax = Math.max(o.bufferedMax, view.bufferedBytes);
  }

  /** The packet lab's counters over one interval. */
  addLink(player: PlayerKey, d: LinkDelta): void {
    const into = this.measuring(player);
    if (!into) return;
    const l = into.link;
    l.readings++;
    l.upPackets += d.upPackets;
    l.upDrops += d.upDrops;
    l.downPackets += d.downPackets;
    l.downDrops += d.downDrops;
    l.upSegments += d.upSegments;
    l.upRetrans += d.upRetrans;
    l.downSegments += d.downSegments;
    l.downRetrans += d.downRetrans;
    if (d.rttMs !== null) l.rttMs.push(d.rttMs);
    l.rtoMaxMs = Math.max(l.rtoMaxMs, d.rtoMs ?? 0);
    if (d.backoff) l.backoffReadings++;
    l.upWireBytes += d.upWireBytes ?? 0;
    l.downWireBytes += d.downWireBytes ?? 0;
    l.sendQMax = Math.max(l.sendQMax, d.downSendQ ?? 0);
    l.notsentMax = Math.max(l.notsentMax, d.downNotsent ?? 0);
    l.backlogMax = Math.max(l.backlogMax, d.downBacklog ?? 0);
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

  /**
   * One of `player`'s projectiles the server counted as a ship hit (`round:id`). Kept for the whole tour as well as for the step,
   * so a hit near a step's edge is still matched with what the page drew a moment before or after.
   */
  addHitShot(player: PlayerKey, id: string): void {
    this.allShotIds[player].hit.add(id);
    this.measuring(player)?.shotIds.hit.push(id);
  }

  /** The server's combat events for one player (lab.ts tallyCombat). */
  addCombat(player: PlayerKey, counts: Partial<CombatCounts>): void {
    const into = this.measuring(player);
    if (!into) return;
    for (const [k, v] of Object.entries(counts) as Array<[keyof CombatCounts, number]>) into.combat[k] += v;
  }

  /** Disconnects, reconnects, kicks: kept even while settling. */
  addEvent(player: PlayerKey, text: string): void {
    const s = this.segments[this.segments.length - 1];
    if (s && s.endedAt === null) s.players[player].events.push(`${((this.now() - s.startedAt) / 1000).toFixed(1)}s ${text}`);
  }

  report(name: string, environment: Record<string, string>, createdAt = new Date().toISOString()): Report {
    // A report written mid-step counts each page's latest sample too.
    for (const segment of this.segments) {
      for (const key of PLAYERS) {
        const t = segment.players[key];
        if (t.pending) commit(t, t.pending);
        t.pending = null;
      }
    }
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
          holdMaxMs: s.holdMs.length || s.holdOpenMs > 0 ? Math.round(Math.max(s.holdOpenMs, ...s.holdMs)) : drawnMinutes > 0 ? 0 : null,
          ownJumpsPerMin: round(rate(s.ownJumpsPx)),
          remoteJumpsPerMin: round(rate(s.remoteJumpsPx)),
          worldJumpsPerMin: round(rate(s.worldJumpsPx)),
          shotJumpsPerMin: round(rate(s.shotJumpsPx)),
          renderDelayP50Ms: round(delay?.p50),
          renderDelayMaxMs: round(delay?.max),
          underrunPct: round(s.drawnFrames ? (100 * s.underrunFrames) / s.drawnFrames : null, 2),
          holdingPct: round(s.drawnFrames ? (100 * s.holdingFrames) / s.drawnFrames : null, 2),
          underrunMaxMs: round(largest(s.underrunOpenMs > 0 ? [...s.underrunMs, s.underrunOpenMs] : s.underrunMs)),
          remoteErrorP95Px: round(remoteError?.p95, 1),
          remoteErrorMaxPx: round(remoteError?.max, 1),
          worldErrorP95Px: round(worldError?.p95, 1),
          worldErrorMaxPx: round(worldError?.max, 1),
          recoveryMaxMs: round(largest(s.recoveryMs)),
          jumpMaxPx: round(jumps.length ? Math.max(...jumps) : drawnMinutes > 0 ? 0 : null),
          rttMeanMs: round(stats(t.rtt)?.mean),
          rttP95Ms: round(stats(t.rtt)?.p95),
          snapshotGapP99Ms: round(stats(s.snapshotGapMs)?.p99),
          snapshotGapMaxMs: round(stats(s.snapshotGapMs)?.max),
          ...linkReport(t.link),
          ...congestionReport(t, age?.max ?? null, measuredSeconds),
          downKbps: round(per(t.downBytes, 8 / 1000)),
          upKbps: round(per(t.upBytes, 8 / 1000)),
          messagesDropped: t.dropped,
          serverQueueMean: round(stats(t.serverQueue)?.mean, 2),
          serverQueueMax: stats(t.serverQueue)?.max ?? null,
          serverStarvedPct: round(t.ticks ? (100 * t.starvedTicks) / t.ticks : null, 2),
          shotsFired: t.combat.shots,
          shotHits: t.combat.shotHits,
          seenShotHits: t.combat.seenHits,
          lasersFired: t.combat.lasers,
          laserHits: t.combat.laserHits,
          hitsTaken: t.combat.taken,
          seenAgreementPct: round(t.combat.seenHits ? (100 * t.combat.shotHits) / t.combat.seenHits : null, 0),
          seenMissedPct: (() => {
            const seen = new Set(t.shotIds.seen);
            const missed = [...seen].filter((id) => !this.allShotIds[key].hit.has(id)).length;
            return round(seen.size ? (100 * missed) / seen.size : null, 0);
          })(),
          hitUnseenPct: (() => {
            const hit = new Set(t.shotIds.hit);
            const unseen = [...hit].filter((id) => !this.allShotIds[key].seen.has(id)).length;
            return round(hit.size ? (100 * unseen) / hit.size : null, 0);
          })(),
          events: t.events,
        };
      }
      const h = segment.host;
      const serverTickHz = round(h.seconds > 0 ? h.ticks / h.seconds : null);
      const late = PLAYERS.flatMap((key) => segment.players[key].samples.controlGapMs.map((gap) => gap - CLOCK_INTERVAL_MS));
      const clientWorstStallMs = Math.max(0, Math.round(late.length ? Math.max(...late) : 0));
      const clientStalls = late.filter((ms) => ms >= CLIENT_PAUSE_MS).length;
      const clientHiddenMs = Math.round(Math.max(...PLAYERS.map((key) => segment.players[key].samples.hiddenMs)));
      const clientIdle = PLAYERS.filter((key) => segment.players[key].samples.frameMs.length < measuredSeconds * 60 * IDLE_FRACTION);
      const clientCensoredPct = round(Math.max(...PLAYERS.map((key) => {
        const t = segment.players[key];
        return t.seenSamples ? (100 * t.censoredSamples) / t.seenSamples : 0;
      })), 1)!;
      const host: HostReport = {
        serverTickHz,
        worstStallMs: Math.round(h.worstStallMs),
        stalls: h.stalls,
        clientWorstStallMs,
        clientStalls,
        clientHiddenMs,
        clientIdle,
        clientCensoredPct,
        disturbed: h.stalls > 0 || clientCensoredPct > CENSOR_LIMIT * 100 || clientIdle.length > 0 || (serverTickHz !== null && serverTickHz < MIN_TICK_HZ),
      };
      return { host, title: segment.title, conditions: segment.conditions, seconds: round((end - segment.startedAt) / 1000)!, measuredSeconds: round(measuredSeconds)!, players };
    });
    return { name, createdAt, environment, steps };
  }
}

function congestionReport(t: PlayerTotals, ageMax: number | null, measuredSeconds: number): Pick<PlayerReport, 'snapshotAgeMaxMs' | 'ageAtStartMs' | 'ageAtEndMs' | 'freshAfterMs' | 'stillStale' | 'outSnapshotsPerSec' | 'outSupersededPct' | 'outIntervalP50Ticks' | 'outIntervalMaxTicks' | 'outQueueP95Ms' | 'outInflightMaxMs' | 'outBufferedMaxKiB' | 'outAppKbps' | 'outDeliveryP50Kbps' | 'outDrains' | 'tcpSendQMaxKiB' | 'tcpNotsentMaxKiB' | 'netemBacklogMax' | 'linkDownKbps' | 'linkUpKbps'> {
  const o = t.out;
  const l = t.link;
  const a = t.age;
  const per = (n: number, unit = 1): number | null => (measuredSeconds > 0 ? round((n / measuredSeconds) * unit) : null);
  const seen = a.first !== null || a.freshSince !== null;
  const stillStale = seen && a.freshAt === null;
  return {
    snapshotAgeMaxMs: round(ageMax),
    ageAtStartMs: round(a.first),
    ageAtEndMs: round(a.last),
    freshAfterMs: !seen ? null : a.freshAt !== null ? Math.round(a.freshAt) : Math.round(measuredSeconds * 1000),
    stillStale,
    outSnapshotsPerSec: o.readings ? per(o.sent) : null,
    outSupersededPct: o.readings ? round(o.offered ? (100 * o.superseded) / o.offered : 0) : null,
    outIntervalP50Ticks: round(stats(o.intervalTicks)?.p50),
    outIntervalMaxTicks: round(stats(o.intervalTicks)?.max),
    outQueueP95Ms: round(stats(o.queueMs)?.p95),
    outInflightMaxMs: o.readings ? Math.round(o.inflightMsMax) : null,
    outBufferedMaxKiB: o.readings ? round(o.bufferedMax / 1024) : null,
    outAppKbps: o.readings ? per(o.appBytes, 8 / 1000) : null,
    outDeliveryP50Kbps: round(stats(o.deliveryKbps)?.p50),
    outDrains: o.readings ? o.drains : null,
    tcpSendQMaxKiB: l.readings ? round(l.sendQMax / 1024) : null,
    tcpNotsentMaxKiB: l.readings ? round(l.notsentMax / 1024) : null,
    netemBacklogMax: l.readings ? l.backlogMax : null,
    linkDownKbps: l.readings ? per(l.downWireBytes, 8 / 1000) : null,
    linkUpKbps: l.readings ? per(l.upWireBytes, 8 / 1000) : null,
  };
}

function linkReport(l: LinkTotals): Pick<PlayerReport, 'linkUpLossPct' | 'linkDownLossPct' | 'tcpRetransUpPct' | 'tcpRetransDownPct' | 'tcpRttP50Ms' | 'tcpRttMaxMs' | 'tcpRtoMaxMs' | 'tcpBackoffReadings'> {
  const pct = (part: number, whole: number): number | null => (l.readings && whole > 0 ? round((100 * part) / whole, 2) : l.readings ? 0 : null);
  const rtt = stats(l.rttMs);
  return {
    linkUpLossPct: pct(l.upDrops, l.upPackets + l.upDrops),
    linkDownLossPct: pct(l.downDrops, l.downPackets + l.downDrops),
    tcpRetransUpPct: pct(l.upRetrans, l.upSegments),
    tcpRetransDownPct: pct(l.downRetrans, l.downSegments),
    tcpRttP50Ms: round(rtt?.p50),
    tcpRttMaxMs: round(rtt?.max),
    tcpRtoMaxMs: l.readings ? l.rtoMaxMs : null,
    tcpBackoffReadings: l.readings ? l.backoffReadings : null,
  };
}

/** What the impairment actually did, at the application and (in the packet lab) in the kernel: the observed side of a step. */
const OBSERVED: Array<[keyof PlayerReport, string]> = [
  ['rttMeanMs', 'game rtt ms'],
  ['rttP95Ms', 'game rtt p95 ms'],
  ['snapshotGapP95Ms', 'snap gap p95 ms'],
  ['snapshotGapP99Ms', 'snap gap p99 ms'],
  ['snapshotGapMaxMs', 'snap gap max ms'],
  ['messagesDropped', 'messages lost'],
  ['linkUpLossPct', 'pkt loss ↑ %'],
  ['linkDownLossPct', 'pkt loss ↓ %'],
  ['tcpRetransUpPct', 'tcp retrans ↑ %'],
  ['tcpRetransDownPct', 'tcp retrans ↓ %'],
  ['tcpRttP50Ms', 'tcp rtt p50 ms'],
  ['tcpRttMaxMs', 'tcp rtt max ms'],
  ['tcpRtoMaxMs', 'tcp rto max ms'],
  ['tcpBackoffReadings', 'readings in backoff'],
];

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

/** How congestion was handled, and what the client saw of it (docs/multiplayer-congestion.md). */
export const CONGESTION: Array<[keyof PlayerReport, string]> = [
  ['ageAtStartMs', 'age at start ms'],
  ['snapshotAgeMaxMs', 'snap age max ms'],
  ['ageAtEndMs', 'age at end ms'],
  ['freshAfterMs', 'fresh after ms'],
  ['outSnapshotsPerSec', 'sent /s'],
  ['outSupersededPct', 'superseded %'],
  ['outIntervalP50Ticks', 'interval p50'],
  ['outIntervalMaxTicks', 'interval max'],
  ['outQueueP95Ms', 'queue p95 ms'],
  ['outInflightMaxMs', 'unacked max ms'],
  ['outBufferedMaxKiB', 'buffered max KiB'],
  ['tcpSendQMaxKiB', 'send-q max KiB'],
  ['netemBacklogMax', 'netem backlog pkts'],
  ['outAppKbps', 'payload kbit/s'],
  ['linkDownKbps', 'wire ↓ kbit/s'],
  ['outDrains', 'drains'],
];

/** Who hit whom, by the server and by the shooter's own screen (docs/multiplayer-combat.md); shown when anyone fired. */
export const COMBAT: Array<[keyof PlayerReport, string]> = [
  ['shotsFired', 'shots'],
  ['shotHits', 'shot hits'],
  ['seenShotHits', 'hits seen'],
  ['seenAgreementPct', 'server / seen %'],
  ['seenMissedPct', 'seen, not counted %'],
  ['hitUnseenPct', 'counted, not seen %'],
  ['lasersFired', 'lasers'],
  ['laserHits', 'laser hits'],
  ['hitsTaken', 'hits taken'],
];

const cell = (v: unknown): string => (v === null || v === undefined ? '-' : String(v));

export function reportMarkdown(report: Report): string {
  const lines = [`# Network lab report: ${report.name}`, '', `Created ${report.createdAt}.`, ''];
  for (const [k, v] of Object.entries(report.environment)) lines.push(`- ${k}: ${v}`);
  const disturbed = report.steps.filter((s) => s.host.disturbed).length;
  if (disturbed) {
    lines.push('', `**${disturbed} of ${report.steps.length} steps are marked DISTURBED: the machine running the lab, or the browser, stalled or was hidden, so those numbers describe the machine as much as the netcode. Close other heavy programs and run again before using them as a baseline.**`);
  }
  for (const step of report.steps) {
    const h = step.host;
    lines.push('', `## ${step.title}${h.disturbed ? ' (DISTURBED)' : ''}`, '', `Conditions: ${step.conditions}. ${step.measuredSeconds} s measured of ${step.seconds} s.`);
    const away = [
      h.clientCensoredPct ? ` ${h.clientCensoredPct}% of the browser's samples left out around its pauses.` : '',
      h.clientHiddenMs ? ` The lab window was hidden for ${(h.clientHiddenMs / 1000).toFixed(1)} s.` : '',
      h.clientIdle?.length ? ` ${h.clientIdle.map((p) => p.toUpperCase()).join(', ')} drew almost nothing (hidden or frozen).` : '',
    ].join('');
    lines.push(`Host: server ${cell(h.serverTickHz)} Hz, worst stall ${h.worstStallMs} ms, ${h.stalls} stalls of ${HOST_STALL_MS} ms or more. Browser: worst stall ${h.clientWorstStallMs ?? '-'} ms, ${h.clientStalls ?? '-'} stalls of ${CLIENT_PAUSE_MS} ms or more.${away}`, '');
    lines.push(`| player | ${COLUMNS.map((c) => c[1]).join(' | ')} |`, `|---|${COLUMNS.map(() => '---:').join('|')}|`);
    for (const key of PLAYERS) lines.push(`| ${key} | ${COLUMNS.map((c) => cell(step.players[key][c[0]])).join(' | ')} |`);
    lines.push('', 'Observed:', '', `| player | ${OBSERVED.map((c) => c[1]).join(' | ')} |`, `|---|${OBSERVED.map(() => '---:').join('|')}|`);
    for (const key of PLAYERS) lines.push(`| ${key} | ${OBSERVED.map((c) => cell(step.players[key][c[0]])).join(' | ')} |`);
    lines.push('', 'Congestion:', '', `| player | ${CONGESTION.map((c) => c[1]).join(' | ')} |`, `|---|${CONGESTION.map(() => '---:').join('|')}|`);
    for (const key of PLAYERS) {
      const r = step.players[key];
      lines.push(`| ${key} | ${CONGESTION.map((c) => (c[0] === 'freshAfterMs' && r.stillStale ? `never (${cell(r.freshAfterMs)}+)` : c[0] === 'ageAtStartMs' && (r.ageAtStartMs ?? 0) > INHERITED_AGE_MS ? `${cell(r.ageAtStartMs)} (inherited)` : cell(r[c[0]]))).join(' | ')} |`);
    }
    if (PLAYERS.some((key) => step.players[key].shotsFired || step.players[key].lasersFired)) {
      lines.push('', 'Combat:', '', `| player | ${COMBAT.map((c) => c[1]).join(' | ')} |`, `|---|${COMBAT.map(() => '---:').join('|')}|`);
      for (const key of PLAYERS) lines.push(`| ${key} | ${COMBAT.map((c) => cell(step.players[key][c[0]])).join(' | ')} |`);
    }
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
    if (PLAYERS.some((key) => step.players[key].shotsFired || other.players[key].shotsFired)) {
      lines.push('', `| player | ${COMBAT.map((c) => c[1]).join(' | ')} |`, `|---|${COMBAT.map(() => '---:').join('|')}|`);
      for (const key of PLAYERS) lines.push(`| ${key} | ${COMBAT.map((c) => `${cell(step.players[key][c[0]])} → ${cell(other.players[key][c[0]])}`).join(' | ')} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
