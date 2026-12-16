import { describe, expect, it } from 'vitest';
import { SeatWatch, type SeatView } from '../server/seats';

const seat = (over: Partial<SeatView> = {}): SeatView => ({ id: 'a', connected: true, ship: 2, score: 300, lives: 3, ...over });

describe('seat watch', () => {
  it('records a loss and a resume with the state the ship had each time', () => {
    const w = new SeatWatch();
    expect(w.observe([seat()])).toEqual(['joined']);
    expect(w.observe([seat()])).toEqual([]);
    expect(w.observe([seat({ connected: false })])).toEqual(['connection lost (server side) [ship 2, score 300, lives 3]']);
    expect(w.observe([seat({ score: 320 })])).toEqual(['resumed its seat [ship 2, score 320, lives 3]']);
  });

  it('records a removed seat and a new one', () => {
    const w = new SeatWatch();
    w.observe([seat()]);
    expect(w.observe([])).toEqual(['server removed the seat']);
    expect(w.observe([])).toEqual([]);
    expect(w.observe([seat({ id: 'b' })])).toEqual(['joined']);
    expect(w.observe([seat({ id: 'c' })])).toEqual(['rejoined in a new seat']);
  });

  it('records two seats under one name once, and when it is over', () => {
    const w = new SeatWatch();
    w.observe([seat()]);
    const events = w.observe([seat({ connected: false }), seat({ id: 'b', ship: 5 })]);
    expect(events).toContain('DUPLICATE: 2 seats under this name');
    expect(events).toContain('rejoined in a new seat');
    expect(w.observe([seat({ connected: false }), seat({ id: 'b', ship: 5 })])).toEqual([]);
    expect(w.observe([seat({ id: 'b', ship: 5 })])).toEqual(['duplicate seat gone']);
  });
});
