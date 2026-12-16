import { describe, expect, it } from 'vitest';
import { JumpDetector, stats } from '../shared/measure';

const DT = 1 / 60;

describe('stats', () => {
  it('summarises, by nearest rank', () => {
    expect(stats(Array.from({ length: 100 }, (_, i) => i + 1))).toMatchObject({ n: 100, mean: 50.5, p50: 50, p95: 95, p99: 99, max: 100 });
    expect(stats([])).toBeNull();
  });
});

describe('jump detector', () => {
  const ship = (x: number, epoch = 'alive') => [{ key: 's1', x, y: 100, maxSpeed: 300, epoch }];

  it('accepts a ship moving as fast as ships can, turning on the spot included', () => {
    const d = new JumpDetector();
    let x = 100;
    for (let i = 0; i < 60; i++) {
      x += (i % 20 < 10 ? 1 : -1) * 300 * DT;
      expect(d.update(ship(x), DT)).toEqual([]);
    }
  });

  it('reports a ship that moved further than it can', () => {
    const d = new JumpDetector();
    d.update(ship(100), DT);
    const [jump] = d.update(ship(140), DT);
    expect(jump?.key).toBe('s1');
    expect(jump?.excess).toBeCloseTo(40 - 300 * DT * 1.25, 5);
  });

  it('judges a ship that moves in whole simulation ticks by the ticks it ran, not the length of the frame', () => {
    // Below 60 fps some frames hold two ticks: a boosted ship (750 px/s) covers 25 px in a 16 ms frame and that is no jump.
    const d = new JumpDetector();
    const boosted = (x: number, seconds: number) => [{ key: 's1', x, y: 0, maxSpeed: 750, seconds }];
    d.update(boosted(0, DT), DT);
    expect(d.update(boosted(25, 2 * DT), 0.016)).toEqual([]);
    // The same 25 px in a frame that ran no tick at all is a correction the player sees.
    expect(d.update(boosted(50, 0), 0.016)).toHaveLength(1);
  });

  it('excuses a respawn', () => {
    const d = new JumpDetector();
    d.update(ship(100), DT);
    expect(d.update(ship(900, 'respawned'), DT)).toEqual([]);
  });

  it('judges a drifting rock against its own speed, and reports only the jump', () => {
    const d = new JumpDetector();
    const rock = (x: number) => [{ key: 'a1', x, y: 0 }];
    for (let i = 0; i < 10; i++) expect(d.update(rock(100 + i), DT)).toEqual([]);
    expect(d.update(rock(140), DT)).toHaveLength(1);
    expect(d.update(rock(141), DT)).toEqual([]);
  });

  it('counts one bad velocity estimate once, not on every frame after it', () => {
    const d = new JumpDetector();
    const rock = (x: number) => [{ key: 'a1', x, y: 0 }];
    d.update(rock(100), DT);
    d.update(rock(130), DT); // a catch-up: the velocity measured here is not the rock's
    let jumps = 0;
    for (let i = 1; i <= 30; i++) jumps += d.update(rock(130 + i), DT).length;
    expect(jumps).toBe(1);
  });

  it('reports a rock that stands still and then leaps to catch up', () => {
    const d = new JumpDetector();
    const rock = (x: number) => [{ key: 'a1', x, y: 0 }];
    for (let i = 0; i < 5; i++) d.update(rock(100 + i * 2), DT);
    for (let i = 0; i < 6; i++) d.update(rock(108), DT);
    expect(d.update(rock(122), DT).length).toBe(1);
  });
});
