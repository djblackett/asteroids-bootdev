import { describe, expect, it } from 'vitest';
import { runSim, type SimScenario } from '../sim/netsim';
import { poolRemote, replayRemote, type RemoteTrace } from '../sim/remote';
import { INTERP_SCENARIOS } from '../sim/scenarios';

const broadband = { latencyMs: 20, jitterMs: 3 };
const healthy: SimScenario = { name: 't-healthy', title: 'healthy', seconds: 10, warmupSeconds: 4, link: broadband };
const troubled: SimScenario = {
  name: 't-troubled',
  title: 'download hiccups, a stall, and others catching up',
  seconds: 14,
  warmupSeconds: 4,
  link: broadband,
  down: { latencyMs: 40, jitterMs: 30 },
  interruptions: [
    { at: 2, seconds: 0.3, dirs: ['down'] },
    { at: 5, seconds: 1.5, dirs: ['down'] },
    { at: 9, seconds: 0.4, dirs: ['up'], players: [1, 2] },
  ],
};

const drawnChecksums = (trace: RemoteTrace): number[] => trace.frames.filter((f) => f[2] === 1).map((f) => f[3]);

describe('interpolation lab', () => {
  it('replaying a trace draws exactly what the live client drew, for the baseline and for stateful strategies', () => {
    for (const strategy of ['fixed', 'hybrid', 'elastic']) {
      const live = runSim(troubled, { strategy: 'bounded', inputPolicy: 'catchup', seed: 4, trace: true, interpolation: strategy });
      const trace = live.trace as RemoteTrace;
      expect(trace.arrivals.length, strategy).toBeGreaterThan(400);
      expect(replayRemote(trace, strategy).checksums, strategy).toEqual(drawnChecksums(trace));
    }
  }, 30_000);

  it('no interpolation strategy can change the game: with the autopilots steering by snapshots, every game is identical', () => {
    const digests = new Set<string>();
    for (const interpolation of ['fixed', 'adaptive', 'velocity', 'smooth', 'elastic', 'hybrid']) {
      const r = runSim(troubled, { strategy: 'bounded', inputPolicy: 'catchup', seed: 2, interpolation, botSees: 'snapshot' });
      digests.add(`${r.gameDigest}|${r.hits}|${r.score}`);
    }
    expect(digests.size).toBe(1);
    // The check can fail: autopilots that steer by what they see do play differently when it is drawn differently.
    const a = runSim(troubled, { strategy: 'bounded', inputPolicy: 'catchup', seed: 2, interpolation: 'fixed' });
    const b = runSim(troubled, { strategy: 'bounded', inputPolicy: 'catchup', seed: 2, interpolation: 'hybrid' });
    expect(a.gameDigest).not.toBe(b.gameDigest);
  }, 30_000);

  it('measures the baseline on a healthy link as clean: no underrun, asteroids where they are, no jumps', () => {
    const trace = runSim(healthy, { strategy: 'bounded', inputPolicy: 'catchup', seed: 1, trace: true, interpolation: 'fixed' }).trace as RemoteTrace;
    const f = poolRemote([replayRemote(trace, 'fixed')]);
    expect(f.underrunPct).toBe(0);
    expect(f.kinds.asteroid.entityFrames).toBeGreaterThan(1000);
    expect(f.kinds.asteroid.errorP95).toBeLessThan(0.5);
    expect(f.kinds.asteroid.phantomPct).toBeLessThan(1);
    expect(f.kinds.ship.jumpsPerMin).toBe(0);
    expect(f.kinds.asteroid.jumpsPerMin).toBe(0);
    // About the interpolation delay plus the 20 ms link.
    expect(f.delayP50Ms).toBeGreaterThan(110);
    expect(f.delayP50Ms).toBeLessThan(125);
  }, 30_000);

  it('pools seeds honestly: a max is the largest of any run, a rate is over all the time measured', () => {
    const scenario = INTERP_SCENARIOS.find((s) => s.name === 'down-hiccups') as SimScenario;
    const short = { ...scenario, seconds: 12 };
    const runs = [1, 2].map((seed) => replayRemote(runSim(short, { strategy: 'bounded', inputPolicy: 'catchup', seed, trace: true }).trace as RemoteTrace, 'fixed'));
    const pooled = poolRemote(runs);
    const largest = Math.max(...runs.flatMap((r) => r.kinds.asteroid.jumps));
    expect(largest).toBeGreaterThan(0);
    expect(pooled.kinds.asteroid.jumpMax).toBeCloseTo(largest, 1);
    expect(pooled.longestUnderrunMs).toBe(Math.round(Math.max(...runs.flatMap((r) => r.underruns))));
    expect(pooled.recoveryMs.length).toBe(runs[0]!.recoveryMs.length * 2);
  }, 30_000);

  it('has the scenarios the documentation describes', () => {
    expect(INTERP_SCENARIOS.map((s) => s.name)).toEqual([
      'healthy',
      'far',
      'jitter',
      'bad-down',
      'bad-onset',
      'down-hiccups',
      'down-stalls',
      'stalls',
      'others-hiccups',
      'others-stalls',
      'versus-mixed',
      'combat',
    ]);
  });
});
