/**
 * The headline rule of the data design system (7.1): weighted average, weighted
 * median, and the leave-one-out test that hands the headline to the median.
 */
import { wstats, type WeightedSample } from '../../../src/services/perps/weighted-stats';

const sample = (id: string, value: number, weight: number): WeightedSample => ({ id, value, weight });

describe('wstats', () => {
  it('weights the average and takes the first value where the cumulative weight reaches half', () => {
    const stats = wstats([sample('a', 1, 1), sample('b', 2, 1), sample('c', 10, 2)]);
    expect(stats.avg).toBeCloseTo((1 + 2 + 20) / 4, 12);
    // Ascending: 1 (1), 2 (2), 10 (4): half of 4 is reached at 2.
    expect(stats.med).toBe(2);
    expect(stats.n).toBe(3);
  });

  it('takes the median at exactly half the weight, not after it', () => {
    expect(wstats([sample('a', 1, 1), sample('b', 3, 1)]).med).toBe(1);
  });

  it('keeps the average as the headline when no market moves it much, and still names the one that moves it most', () => {
    const stats = wstats([sample('big', -10, 100), sample('x', -6, 50), sample('y', -6, 50)]);
    expect(stats.flip).toBe(false);
    expect(stats.head).toBe(stats.avg);
    expect(stats.headKind).toBe('avg');
    expect(stats.influencer?.id).toBe('big');
    expect(stats.influencer?.without).toBeCloseTo(-6, 12);
  });

  it('hands the headline to the median when removing one market flips the sign of the average', () => {
    // Average -2.5, +0.4 without the big one; the median stays with the crowd.
    const stats = wstats([sample('big', -30, 10), sample('p', 1, 20), sample('q', 2, 20), sample('r', 0.5, 20)]);
    expect(stats.avg as number).toBeLessThan(0);
    expect(stats.influencer?.id).toBe('big');
    expect((stats.influencer?.without as number)).toBeGreaterThan(0);
    expect(stats.flip).toBe(true);
    expect(stats.headKind).toBe('med');
    expect(stats.head).toBe(stats.med);
    expect(stats.med).toBe(1);
  });

  it('flips when the average moves by more than half its size without changing sign', () => {
    // avg 10; without `big` it is 4: a shift of 6, more than half of 10.
    const crowd = (value: number): WeightedSample[] => Array.from({ length: 10 }, (_, i) => sample(`c${i}`, value, 0.5));
    const stats = wstats([sample('big', 40, 1), ...crowd(4)]);
    expect(stats.avg).toBeCloseTo(10, 12);
    expect(stats.influencer?.without).toBeCloseTo(4, 12);
    expect(stats.flip).toBe(true);
    // And at exactly half it does not: shift 5 of 10.
    expect(wstats([sample('big', 35, 1), ...crowd(5)]).flip).toBe(false);
  });

  it('has nothing to say about no sample, or samples that weigh nothing', () => {
    const none = { n: 0, avg: null, med: null, flip: false, influencer: null, head: null, headKind: null };
    expect(wstats([])).toEqual(none);
    expect(wstats([sample('a', 5, 0), sample('b', 6, 0)])).toEqual(none);
  });

  it('answers a single market with its own value, and no market to remove', () => {
    const stats = wstats([sample('only', -3, 7)]);
    expect(stats).toMatchObject({ n: 1, avg: -3, med: -3, flip: false, influencer: null, head: -3, headKind: 'avg' });
  });

  it('counts a market of weight zero in n and leaves it out of every figure', () => {
    const stats = wstats([sample('a', 1, 2), sample('b', 100, 0), sample('c', 3, 2)]);
    expect(stats.n).toBe(3);
    expect(stats.avg).toBe(2);
  });

  it('does not reorder or change the samples it is given', () => {
    const samples = [sample('b', 2, 1), sample('a', 1, 1)];
    wstats(samples);
    expect(samples.map((s) => s.id)).toEqual(['b', 'a']);
  });
});
