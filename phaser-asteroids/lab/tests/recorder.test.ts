import { describe, expect, it } from 'vitest';
import { emptySample } from '../shared/measure';
import { Recorder, compareMarkdown, reportMarkdown } from '../server/recorder';

describe('recorder', () => {
  it('measures each step after it has settled, and rates jumps per minute drawn', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('one', 'clean', 2);
    r.addSample('p1', { ...emptySample(), frameMs: [999] });
    now = 3000;
    r.addSample('p1', { ...emptySample(), frameMs: Array(600).fill(10), bufferMs: [50, -10], ownJumpsPx: [30], snapshots: 30 });
    for (const p of ['p2', 'p3', 'p4'] as const) r.addSample(p, { ...emptySample(), frameMs: Array(60).fill(16) });
    r.addTraffic('p1', 1000, 4000, 2);
    r.addHost(60, 1, 5);
    now = 4000;
    const report = r.report('t', {}, 'now');
    const step = report.steps[0]!;
    expect(step.players.p1).toMatchObject({ measuredFrames: 600, fps: 100, starvedPct: 50, ownJumpsPerMin: 10, downKbps: 16, upKbps: 4, messagesDropped: 2, jumpMaxPx: 30 });
    expect(step.host).toMatchObject({ serverTickHz: 60, disturbed: false, clientHiddenMs: 0, clientIdle: [], clientCensoredPct: 0 });
    expect(reportMarkdown(report)).not.toMatch(/DISTURBED/);
    expect(compareMarkdown(report, report)).toMatch(/100 → 100/);
  });

  it("counts each player's shots and hits by the server, against the hits their own page drew", () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('duel', 'clean', 0);
    r.addCombat('p1', { shots: 10 });
    r.addCombat('p1', { shotHits: 3, lasers: 2, laserHits: 1 });
    r.addCombat('p2', { taken: 4 });
    // A page's own count is kept even from a sample its pause leaves out, as the server's is.
    r.addSample('p1', { ...emptySample(), ownShots: 10, seenHits: 4, seenHitIds: ['1:5', '1:6', '1:7', '1:8'], controlGapMs: [400] });
    // Shot by shot: two of the four seen hits counted, one counted hit never seen.
    for (const id of ['1:5', '1:6', '1:9']) r.addHitShot('p1', id);
    now = 1000;
    const report = r.report('t', {}, 'now');
    expect(report.steps[0]!.players.p1).toMatchObject({ shotsFired: 10, shotHits: 3, seenShotHits: 4, seenAgreementPct: 75, seenMissedPct: 50, hitUnseenPct: 33, lasersFired: 2, laserHits: 1, hitsTaken: 0 });
    expect(report.steps[0]!.players.p2).toMatchObject({ hitsTaken: 4, seenAgreementPct: null, seenMissedPct: null, hitUnseenPct: null });
    expect(reportMarkdown(report)).toMatch(/Combat:[\s\S]*\| p1 \| 10 \| 3 \| 4 \| 75 \| 50 \| 33 \| 2 \| 1 \| 0 \|/);
    // A tour that does not fight shows no combat table.
    const quiet = new Recorder(() => 0);
    quiet.begin('calm', 'clean', 0);
    expect(reportMarkdown(quiet.report('t', {}, 'now'))).not.toMatch(/Combat:/);
  });

  it('matches a seen hit with a server hit from the step before or after (a shot hits near a step boundary)', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('one', 'clean', 0);
    r.addHitShot('p1', '1:5');
    now = 1000;
    r.begin('two', 'clean', 0);
    r.addSample('p1', { ...emptySample(), seenHits: 1, seenHitIds: ['1:5'] });
    now = 2000;
    const steps = r.report('t', {}, 'now').steps;
    expect(steps[0]!.players.p1).toMatchObject({ hitUnseenPct: 0 });
    expect(steps[1]!.players.p1).toMatchObject({ seenMissedPct: 0 });
  });

  it('flags a step in which the machine stalled', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('one', 'clean', 0);
    r.addHost(10, 0.5, 300);
    now = 500;
    const report = r.report('t', {}, 'now');
    expect(report.steps[0]!.host).toMatchObject({ disturbed: true, stalls: 1, serverTickHz: 20 });
    expect(reportMarkdown(report)).toMatch(/DISTURBED/);
  });

  it('flags a step in which the window was hidden, or a page drew nothing', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('one', 'clean', 0);
    for (const p of ['p1', 'p2', 'p3'] as const) r.addSample(p, { ...emptySample(), frameMs: Array(300).fill(16) });
    r.addHost(60, 5, 5);
    now = 5000;
    // P4 never said anything: its page was hidden to the end.
    const idle = r.report('t', {}, 'now').steps[0]!;
    expect(idle.players.p4.fps).toBeNull();
    expect(idle.host).toMatchObject({ disturbed: true, clientIdle: ['p4'], clientHiddenMs: 0 });

    r.begin('two', 'clean', 0);
    // Hidden for most of the step: nearly everything is left out.
    for (let i = 0; i < 10; i++) {
      for (const p of ['p1', 'p2', 'p3', 'p4'] as const) r.addSample(p, { ...emptySample(), frameMs: Array(30).fill(16), hiddenMs: p === 'p1' && i % 3 === 0 ? 1500 : 0 });
    }
    r.addHost(60, 5, 5);
    now = 10_000;
    const report = r.report('t', {}, 'now');
    expect(report.steps[1]!.host).toMatchObject({ disturbed: true, clientIdle: ['p1'], clientHiddenMs: 6000 });
    expect(report.steps[1]!.host.clientCensoredPct).toBeGreaterThan(25);
    expect(reportMarkdown(report)).toMatch(/window was hidden for 6\.0 s/);
    expect(reportMarkdown(report)).toMatch(/P4 drew almost nothing/);
  });

  it('leaves out what a short browser pause touched, and keeps the rest of the step', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('one', 'clean', 0);
    for (let i = 0; i < 20; i++) {
      for (const p of ['p1', 'p2', 'p3', 'p4'] as const) {
        // The pause: its long frame lands in sample 9, the late lab clock in sample 10.
        const frameMs = [...Array(29).fill(16), i === 9 ? 400 : 16];
        r.addSample(p, { ...emptySample(), frameMs, underrunMs: i === 9 || i === 11 ? [300] : [], controlGapMs: i === 10 ? [450] : [50] });
      }
    }
    r.addHost(600, 10, 5);
    now = 10_000;
    const step = r.report('t', {}, 'now').steps[0]!;
    // Samples 9 to 12 are out: 4 of 20.
    expect(step.host).toMatchObject({ disturbed: false, clientCensoredPct: 20, clientStalls: 4, clientWorstStallMs: 400 });
    expect(step.players.p1).toMatchObject({ measuredFrames: 16 * 30, frameMaxMs: 16, underrunMaxMs: 0 });
  });

  it('counts an underrun or a hold that is still going when the step ends', () => {
    let now = 0;
    const r = new Recorder(() => now);
    r.begin('one', 'outage', 0);
    for (let i = 0; i < 10; i++) {
      for (const p of ['p1', 'p2', 'p3', 'p4'] as const) {
        const going = p === 'p1' && i >= 4;
        r.addSample(p, {
          ...emptySample(),
          frameMs: Array(30).fill(16),
          drawnFrames: 30,
          underrunFrames: going ? 30 : 0,
          underrunOpenMs: going ? (i - 3) * 500 : 0,
          holdOpenMs: going ? (i - 3) * 400 : 0,
          controlGapMs: [50],
        });
      }
    }
    r.addHost(600, 10, 5);
    now = 10_000;
    const step = r.report('t', {}, 'now').steps[0]!;
    // The last sample is committed at the report: 6 samples of an underrun still going, 3 s by the last.
    expect(step.players.p1).toMatchObject({ underrunMaxMs: 3000, holdMaxMs: 2400 });
    expect(step.players.p2).toMatchObject({ underrunMaxMs: 0 });
  });
});
