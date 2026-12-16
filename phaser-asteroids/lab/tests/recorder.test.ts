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
    r.addTraffic('p1', 1000, 4000, 2);
    r.addHost(60, 1, 5);
    now = 4000;
    const report = r.report('t', {}, 'now');
    const step = report.steps[0]!;
    expect(step.players.p1).toMatchObject({ measuredFrames: 600, fps: 100, starvedPct: 50, ownJumpsPerMin: 10, downKbps: 16, upKbps: 4, messagesDropped: 2, jumpMaxPx: 30 });
    expect(step.players.p2.fps).toBeNull();
    expect(step.host).toMatchObject({ serverTickHz: 60, disturbed: false });
    expect(reportMarkdown(report)).not.toMatch(/DISTURBED/);
    expect(compareMarkdown(report, report)).toMatch(/100 → 100/);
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
});
