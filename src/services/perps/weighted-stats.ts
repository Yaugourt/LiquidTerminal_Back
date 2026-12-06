import type { WeightedStats } from '../../contracts/perps/market-rows';

/** One market's figure and the weight it counts with. */
export interface WeightedSample {
  id: string;
  value: number;
  weight: number;
}

const EMPTY: WeightedStats = { n: 0, avg: null, med: null, flip: false, influencer: null, head: null, headKind: null };

/**
 * Weighted average, weighted median and the leave-one-out test that decides
 * which of the two leads (the headline rule of the data design system, 7.1).
 *
 * - average = sum(value x weight) / sum(weight);
 * - median = the first value, in ascending order, where the cumulative weight
 *   reaches half the total weight;
 * - for each market, the average without it is (average x W - value x weight) / (W - weight);
 *   the market whose removal moves the average most is the `influencer`;
 * - `flip` when removing it changes the sign of the average, or moves it by
 *   more than half the average's size. Then the headline is the median.
 *
 * Every figure is null when the weights add up to nothing: no sample, or only
 * zero weights.
 */
export function wstats(samples: readonly WeightedSample[]): WeightedStats {
  const total = samples.reduce((sum, sample) => sum + sample.weight, 0);
  if (samples.length === 0 || !(total > 0)) return EMPTY;

  const avg = samples.reduce((sum, sample) => sum + sample.value * sample.weight, 0) / total;

  const ascending = [...samples].sort((a, b) => a.value - b.value);
  let med = ascending[ascending.length - 1].value;
  let cumulative = 0;
  for (const sample of ascending) {
    cumulative += sample.weight;
    if (cumulative >= total / 2) {
      med = sample.value;
      break;
    }
  }

  let influencer: { id: string; without: number } | null = null;
  let largestShift = -1;
  for (const sample of samples) {
    const rest = total - sample.weight;
    if (rest <= 0) continue;
    const without = (avg * total - sample.value * sample.weight) / rest;
    const shift = Math.abs(without - avg);
    if (shift > largestShift) {
      largestShift = shift;
      influencer = { id: sample.id, without };
    }
  }

  const flip =
    influencer !== null &&
    (Math.sign(influencer.without) !== Math.sign(avg) || Math.abs(influencer.without - avg) > Math.abs(avg) / 2);
  return { n: samples.length, avg, med, flip, influencer, head: flip ? med : avg, headKind: flip ? 'med' : 'avg' };
}
