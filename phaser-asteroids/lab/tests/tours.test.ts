import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadScenarios } from '../server/stack';
import { TourRunner, loadTour, type Tour, type TourStep } from '../server/tours';

const root = resolve(__dirname, '..', '..');

describe('scenario files', () => {
  it('all load, with every command valid', () => {
    const { tours, presets } = loadScenarios(root);
    const layered = (name: string): string[] => ['message', 'packet', 'stream'].map((v) => `${name}-${v}`);
    expect([...tours.keys()].sort()).toEqual(
      ['combat', 'combat-fairness', 'coop-beta', ...layered('censor-check'), 'degraded', 'floor', 'interpolation', 'normal', 'packet-smoke', 'prediction', 'recovery', ...layered('release-ladder'), ...layered('release-profiles'), ...layered('release-recovery'), ...layered('release-stress'), 'stalls', 'unstable'].sort(),
    );
    // Only the packet lab can run these.
    expect([...tours.values()].filter((t) => t.requires === 'packet').map((t) => t.name).sort()).toEqual(['censor-check-packet', 'combat-fairness', 'coop-beta', 'packet-smoke', 'release-ladder-packet', 'release-profiles-packet', 'release-recovery-packet', 'release-stress-packet']);
    expect(Object.keys(presets)).toContain('broadband');
    // The duel tour: an empty arena, the duellist autopilot, and compensation switched per step.
    expect(tours.get('combat-fairness')).toMatchObject({ mode: 'versus', arena: 'empty', bot: 'duellist' });
  });

  it('refuses a tour with a mistake before any of it runs', () => {
    const tour = (step: Partial<TourStep>) => ({ name: 'x', steps: [{ title: 't', seconds: 5, ...step }] });
    expect(() => loadTour(tour({ set: ['net p1 latency=oops'] }), {})).toThrow(/latency/);
    expect(() => loadTour(tour({ set: ['view p1'] }), {})).toThrow(/belong in a tour/);
    expect(() => loadTour(tour({ set: ['predict all legacy', 'inputs trim'] }), {})).not.toThrow();
    expect(() => loadTour(tour({ set: ['preset nope all'] }), {})).toThrow(/nope/);
    expect(() => loadTour(tour({ events: [{ at: 9, do: 'clear' }] }), {})).toThrow(/outside/);
    expect(() => loadTour(tour({ set: ['compensate rewind:200'] }), {})).not.toThrow();
    expect(() => loadTour(tour({ set: ['compensate rewind:9000'] }), {})).toThrow(/1 to 1000/);
  });
});

describe('tour runner', () => {
  it('runs steps and their events on time, and finishes', () => {
    let now = 0;
    const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
    const clock = {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => {
        const t = { at: now + ms, fn, live: true };
        timers.push(t);
        return t;
      },
      clearTimeout: (t: unknown) => void ((t as { live: boolean }).live = false),
    };
    const log: string[] = [];
    const runner = new TourRunner(
      { stepStarted: (s) => log.push(`${now} ${s.title}`), run: (line) => log.push(`${now} ${line}`), finished: (ok) => log.push(`${now} done ${ok}`) },
      clock,
    );
    const tour: Tour = { name: 't', title: 't', description: '', seed: 1, mode: 'coop', settleSeconds: 0, steps: [{ title: 'one', seconds: 2, events: [{ at: 1, do: 'drop p1 1' }] }, { title: 'two', seconds: 3 }] };
    runner.start(tour);
    for (now = 0; now <= 6000; now += 100) for (const t of timers) if (t.live && t.at <= now) ((t.live = false), t.fn());
    expect(log).toEqual(['0 one', '1000 drop p1 1', '2000 two', '5000 done true']);
  });
});
