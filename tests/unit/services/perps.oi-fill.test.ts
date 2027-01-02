/**
 * The rule that turns the provider's 30 second open interest samples into an hourly value: the all-zero artefact is
 * dropped, a stray small sample does not pull a large market down, a market that is really small keeps its hours, the
 * hour's value is a median. The samples are RECORDED (`openInterestHistory` of ETH, BTC and xyz:SP500, 2026-12-08) and the
 * expected medians were worked out apart, in Python.
 */
import recorded from '../../fixtures/perps/oi-samples-2026-12-08.json';
import { OI_FILL_MIN_USD } from '../../../src/constants/perps.history-fill';
import { median, oiHourRows, parseOiSamples, type OiSample } from '../../../src/services/perps/perps.oi-fill';

const HOUR = 3_600_000;
const H0 = 1_796_454_000_000;
const source = 'hd-backfill';

type Recorded = { samples: Record<string, Array<{ time: number; openInterest: string; dayNtlVlm: string; markPx: string }>>; expected: Record<string, Record<string, Record<string, number>>> };
const data = recorded as unknown as Recorded;

const market = (id: string) => ({ id, dex: id.includes(':') ? id.split(':')[0] : '', oiUsd: 1 });
const samplesOf = (id: string): OiSample[] => parseOiSamples({ coin: id, history: data.samples[id] }, id).samples;
const sample = (time: number, units: number, mark: number, volume: number | null = 5): OiSample => ({ time, units, mark, volume });
/** `count` samples spread over the hour `hour`, one every 30 s, each from `make(index)`. */
const hourOf = (hour: number, count: number, make: (index: number) => [number, number]): OiSample[] =>
  Array.from({ length: count }, (_, index) => sample(hour + index * 30_000, ...make(index)));

describe('median', () => {
  it('is the middle value of an odd list and the mean of the two middle ones of an even list, whatever the order', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
  });
});

describe('the recorded samples', () => {
  it.each(Object.keys(data.samples))('gives %s the hourly median worked out apart, one row per hour, zeros left out', (id) => {
    const hours = Object.keys(data.expected[id]).map(Number);
    const span = { firstHour: Math.min(...hours), lastHour: Math.max(...hours) };
    const { rows, counts } = oiHourRows(market(id), samplesOf(id), span, source);
    expect(rows.map((row) => row.hourMs)).toEqual(hours.sort((a, b) => a - b));
    for (const row of rows) {
      const want = data.expected[id][String(row.hourMs)];
      expect(row.oiUsd).toBeCloseTo(want.oiUsd, 4);
      expect(row.oiUnits).toBeCloseTo(want.oiUnits, 8);
      expect(row.markPx).toBeCloseTo(want.markPx, 8);
      expect(row.volume24hUsd).toBeCloseTo(want.volume24hUsd, 4);
      expect(row.sampledAtMs).toBe(want.sampledAtMs);
      expect(row).toMatchObject({ market: id, dex: market(id).dex, source });
    }
    expect(counts.artefacts).toBe(Object.values(data.expected[id]).reduce((sum, hour) => sum + hour.zeros, 0));
    expect(counts.small).toBe(0);
    expect(counts.empty).toBe(0);
  });

  it('keeps the zeros out of the figure: the median of an hour with 43 zero rows of 119 is the one of its 76 real samples', () => {
    const id = 'BTC';
    const hour = 1_794_430_800_000;
    const { rows } = oiHourRows(market(id), samplesOf(id), { firstHour: hour, lastHour: hour }, source);
    const withZeros = median(samplesOf(id).filter((s) => s.time >= hour && s.time < hour + HOUR).map((s) => s.units * s.mark));
    expect(withZeros).toBeLessThan(rows[0].oiUsd);
    expect(data.expected[id][String(hour)].zeros).toBe(43);
  });

  it('is the same for samples in any order and for pages that overlap', () => {
    const id = 'ETH';
    const span = { firstHour: H0, lastHour: H0 + 2 * HOUR };
    const ordered = samplesOf(id);
    const shuffled = [...ordered].reverse().concat(ordered.slice(10, 400));
    expect(oiHourRows(market(id), shuffled, span, source).rows).toEqual(oiHourRows(market(id), ordered, span, source).rows);
  });
});

describe('what is an artefact and what is a small market', () => {
  const hour = H0;
  const span = { firstHour: hour, lastHour: hour };

  it('drops a sample with no open interest, no mark price or a figure that is not a number', () => {
    const { rows, counts } = oiHourRows(
      market('A'),
      [...hourOf(hour, 10, () => [100, 50]), sample(hour + 1, 0, 0), sample(hour + 2, 100, 0), sample(hour + 3, Number.NaN, 5), sample(hour + 4, -1, 5)],
      span,
      source
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].oiUsd).toBe(5_000);
    expect(counts).toMatchObject({ samples: 14, artefacts: 4, small: 0, hours: 1 });
  });

  it('leaves a small sample out of an hour that has a large one: a stray reading does not pull the market down', () => {
    const { rows, counts } = oiHourRows(market('A'), [...hourOf(hour, 20, () => [100, 50]), ...hourOf(hour + 600_000, 40, () => [5, 50])], span, source);
    expect(rows[0].oiUsd).toBe(5_000);
    expect(counts.small).toBe(40);
  });

  it('keeps the hours of a market that really is small: every sample is under the floor, so their median is the value', () => {
    expect(OI_FILL_MIN_USD).toBe(1_000);
    const { rows, counts } = oiHourRows(market('SMALL'), hourOf(hour, 20, (index) => [4 + (index % 3), 50]), span, source);
    expect(rows).toHaveLength(1);
    expect(rows[0].oiUsd).toBe(250);
    expect(counts.small).toBe(0);
  });

  it('counts a sample at exactly the floor as large', () => {
    const { rows } = oiHourRows(market('A'), [sample(hour, 20, 50), sample(hour + 30_000, 1, 50)], span, source);
    expect(rows[0].oiUsd).toBe(1_000);
  });

  it('writes no row for an hour with nothing usable, and none for an hour with no sample: never a zero, never a neighbour', () => {
    const { rows, counts } = oiHourRows(
      market('A'),
      [...hourOf(hour, 10, () => [0, 0]), ...hourOf(hour + 2 * HOUR, 10, () => [100, 50])],
      { firstHour: hour, lastHour: hour + 2 * HOUR },
      source
    );
    expect(rows.map((row) => row.hourMs)).toEqual([hour + 2 * HOUR]);
    expect(counts).toMatchObject({ hours: 1, empty: 2, artefacts: 10 });
  });

  it('leaves out the samples outside the span: the hour in progress and the hours before the window', () => {
    const { rows } = oiHourRows(market('A'), [sample(hour - 1, 100, 50), sample(hour, 100, 60), sample(hour + HOUR, 100, 70)], span, source);
    expect(rows).toHaveLength(1);
    expect(rows[0].oiUsd).toBe(6_000);
  });

  it('keeps the 24 h volume and the time of the last sample used', () => {
    const { rows } = oiHourRows(market('A'), [sample(hour, 100, 50, 111), sample(hour + 30_000, 100, 50, 222), sample(hour + 60_000, 0, 0, 0)], span, source);
    expect(rows[0]).toMatchObject({ volume24hUsd: 222, sampledAtMs: hour + 30_000 });
  });
});

describe('parseOiSamples', () => {
  it('reads strings and numbers, and counts the rows that are not samples', () => {
    const parsed = parseOiSamples({ coin: 'BTC', history: [{ time: 1, openInterest: '2.5', markPx: '10', dayNtlVlm: '7' }, { time: 2, openInterest: 3, markPx: 4 }, { time: 3, openInterest: 'x', markPx: '1' }, null, { openInterest: '1', markPx: '1' }] }, 'BTC');
    expect(parsed.samples).toEqual([sample(1, 2.5, 10, 7), sample(2, 3, 4, null)]);
    expect(parsed.invalid).toBe(3);
  });

  it('refuses an answer that is not a list of samples, and an answer for another market', () => {
    expect(() => parseOiSamples(null, 'BTC')).toThrow('Unexpected openInterestHistory payload');
    expect(() => parseOiSamples({ coin: 'BTC' }, 'BTC')).toThrow('Unexpected openInterestHistory payload');
    expect(() => parseOiSamples({ coin: 'ETH', history: [] }, 'BTC')).toThrow('another market');
    expect(parseOiSamples({ coin: 'XYZ:SP500', history: [] }, 'xyz:SP500').samples).toEqual([]);
  });
});
