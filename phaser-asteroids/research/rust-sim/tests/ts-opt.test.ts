// The "optimised TypeScript" verifier (bench-main `--impl ts-opt`): skipping the per-tick motion of particles and stars, which no
// rule reads, must leave every verdict and every tick's gameplay state exactly as it was. Its own file, since it patches prototypes.
import { afterAll, describe, expect, it } from 'vitest';
import { GameSim } from '../../../src/core/game';
import { ParticleSystem } from '../../../src/core/particles';
import { Starfield } from '../../../src/core/starfield';
import { FIXED_DT } from '../../../src/replay/constants';
import { verifyReplay } from '../../../src/replay/verifier';
import { decide } from '../harness/bot';
import { loadFixtures } from '../harness/common';
import { digest, observableRng } from '../harness/digest';

const original = { update: ParticleSystem.prototype.update, scroll: Starfield.prototype.scroll };
const skipPresentation = (on: boolean) => {
  ParticleSystem.prototype.update = on ? function () {} : original.update;
  Starfield.prototype.scroll = on ? function () {} : original.scroll;
};
afterAll(() => skipPresentation(false));

/** State digest after every tick of a bot game: gameplay only, or with particles and stars (`full`). */
function trace(seed: number, ticks: number, full = false): string[] {
  const rng = observableRng(seed);
  const sim = new GameSim({ rng });
  const out: string[] = [];
  for (let t = 0; t < ticks && !sim.isGameOver; t++) {
    sim.step(FIXED_DT, decide(sim, sim.player, t, seed % 2 === 0));
    out.push(digest(sim, rng, full).hex());
  }
  return out;
}

describe('verification without presentation motion', () => {
  it('reproduces every frozen fixture', () => {
    skipPresentation(true);
    try {
      for (const f of loadFixtures()) expect(verifyReplay(f.replay, f.options), f.name).toEqual(f.expected);
    } finally {
      skipPresentation(false);
    }
  });

  it('leaves the gameplay state identical on every tick', () => {
    for (const seed of [2, 7, 27248]) {
      const reference = trace(seed, 6000);
      skipPresentation(true);
      try {
        expect(trace(seed, 6000)).toEqual(reference);
        // Control: the patch is in effect (the presentation state does differ).
        const patchedFull = trace(seed, 600, true);
        skipPresentation(false);
        expect(patchedFull).not.toEqual(trace(seed, 600, true));
      } finally {
        skipPresentation(false);
      }
    }
  });
});
