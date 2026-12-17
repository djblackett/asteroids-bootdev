import { describe, expect, it } from 'vitest';
import type { SimResult, SimScenario } from '../sim/netsim';
import { simMarkdown } from '../sim/summary';

const scenario: SimScenario = { name: 's', title: 'scenario', seconds: 10, link: { latencyMs: 20, jitterMs: 3 } };

/** Only the figures the table reads; the rest of a result does not matter here. */
const run = (seed: number, correctionMaxPx: number, correctionsPerMin: number): SimResult =>
  ({ scenario: 's', strategy: 'bounded', inputPolicy: 'catchup', seed, correctionMaxPx, correctionsPerMin, recoveryMs: [] }) as unknown as SimResult;

describe('the offline lab tables', () => {
  const markdown = simMarkdown([run(1, 40, 10), run(2, 160, 20)], [scenario], [{ strategy: 'bounded', inputPolicy: 'catchup' }], [1, 2]);

  it('show a max column as the largest value seen, with the mean of the runs\' largest beside it', () => {
    expect(markdown).toContain('160 (mean 100)');
  });

  it('show an ordinary column as the mean with its range', () => {
    expect(markdown).toContain('15 [10–20]');
  });

  it('say what the max columns are, and that they are not bounds', () => {
    expect(markdown).toMatch(/measurements, not bounds/);
  });
});
