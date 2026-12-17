import { describe, expect, it } from 'vitest';
import { runSim, type SimScenario } from '../sim/netsim';
import { SIM_SCENARIOS } from '../sim/scenarios';

const broadband = { latencyMs: 20, jitterMs: 3 };
const healthy: SimScenario = { name: 't-healthy', title: 'healthy', seconds: 15, warmupSeconds: 4, link: broadband };
const stalls: SimScenario = {
  name: 't-stalls',
  title: 'stalls',
  seconds: 20,
  warmupSeconds: 4,
  link: broadband,
  interruptions: [
    { at: 3, seconds: 2, dirs: ['up', 'down'] },
    { at: 10, seconds: 3, dirs: ['up'] },
  ],
};

describe('offline network lab', () => {
  it('is deterministic: the same scenario, seed and strategy give the same figures', () => {
    const a = runSim(stalls, { strategy: 'bounded', inputPolicy: 'catchup', seed: 3 });
    const b = runSim(stalls, { strategy: 'bounded', inputPolicy: 'catchup', seed: 3 });
    expect(b).toEqual(a);
    expect(a.measuredSeconds).toBeGreaterThan(19);
    expect(a.score).toBeGreaterThan(0);
  });

  it('on a healthy link, every combination keeps full control with no correction', () => {
    for (const variant of [
      { strategy: 'legacy', inputPolicy: 'trim' },
      { strategy: 'bounded', inputPolicy: 'catchup' },
    ] as const) {
      const r = runSim(healthy, { ...variant, seed: 1 });
      expect(r.livePct).toBe(100);
      expect(r.correctionsPerMin).toBe(0);
      expect(r.ownJumpsPerMin).toBe(0);
    }
  });

  it('through the standard stall scenarios, the recommended combination is corrected far less and drawn where the server has the ship', () => {
    for (const name of ['up-stalls', 'down-stalls', 'stalls', 'down-then-up']) {
      const scenario = SIM_SCENARIOS.find((s) => s.name === name)!;
      for (const seed of [1, 2]) {
        const label = `${name} seed ${seed}`;
        // The others drawn as the prediction tables were measured (`npm run lab:sim` does the same): the bots steer by what they see.
        const before = runSim(scenario, { strategy: 'legacy', inputPolicy: 'trim', seed, interpolation: 'fixed' });
        const after = runSim(scenario, { strategy: 'bounded', inputPolicy: 'catchup', seed, interpolation: 'fixed' });
        expect(after.correctionsPerMin, label).toBeLessThan(before.correctionsPerMin / 3);
        expect(after.snaps, label).toBeLessThanOrEqual(before.snaps);
        expect(after.screenErrorP95Px, label).toBeLessThanOrEqual(Math.max(5, before.screenErrorP95Px / 10));
        // An upload stall costs one honest correction when the client concedes; the others none worth drawing over time.
        if (name === 'down-stalls' || name === 'stalls') expect(after.snaps, label).toBe(0);
        // The price: the controls are held while the link is down.
        expect(after.livePct, label).toBeLessThan(100);
      }
    }
  }, 60_000);

  it('has the scenarios the documentation describes', () => {
    expect(SIM_SCENARIOS.map((s) => s.name)).toEqual(['healthy', 'far', 'jitter', 'bad-up', 'bad-down', 'up-stalls', 'up-hiccups', 'down-stalls', 'stalls', 'down-then-up', 'combat']);
  });
});
