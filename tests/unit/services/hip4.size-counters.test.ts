/** The fill sizes counted on the stream: the five classes, the 24 hours, the holes, and the copy across a restart. */
import { HIP4_FEES_PENDING_MAX, HIP4_HOUR_MS, HIP4_SIZES_GAPS_MAX } from '../../../src/constants/hip4';
import { hip4SizesCopySchema, type Hip4FillLine, type Hip4SizesCopy } from '../../../src/contracts/hip4/fills';
import { hip4SizeClassOf, Hip4SizeCounters } from '../../../src/services/hip4/hip4.size-counters';

const H = HIP4_HOUR_MS;
const NOW = Date.UTC(2026, 11, 7, 12, 30);

let tid = 0;
const line = (sz: number, over: Partial<Hip4FillLine> = {}): Hip4FillLine => {
  tid += 1;
  return { coin: '#10', outcomeId: 1, side: 'B', dir: 'Buy', kind: 'trade', px: 0.5, sz, notionalUsdc: sz * 0.5, fee: null, wallet: '0xa', tid, time: NOW - 1_000, crossed: null, ...over } as Hip4FillLine;
};

/** A counter that has followed the stream since `since`. */
function running(since = NOW - 30 * H): Hip4SizeCounters {
  const counters = new Hip4SizeCounters();
  counters.restore(null, since);
  counters.connected(since);
  return counters;
}
const sizesOf = (counters: Hip4SizeCounters, now = NOW) => counters.read(now)!.sizes;

/** Through JSON and the schema, as the copy goes to Redis and back. */
const stored = (counters: Hip4SizeCounters, now: number): Hip4SizesCopy => hip4SizesCopySchema.parse(JSON.parse(JSON.stringify(counters.copy(now))));

it.each([
  [0.4, 0],
  [1, 0],
  [1.9, 0],
  [2, 1],
  [9, 1],
  [9.99, 1],
  [10, 2],
  [99, 2],
  [100, 3],
  [999.5, 3],
  [1_000, 4],
  [5_000_000, 4],
])('a size of %d is in class %d', (size, index) => expect(hip4SizeClassOf(size)).toBe(index));

describe('the counts', () => {
  it('take the trades only, with their contracts and notional', () => {
    const counters = running();
    for (const sz of [1, 5, 50, 500, 5_000]) counters.count(line(sz), NOW);
    for (const kind of ['split', 'merge', 'negate'] as const) counters.count(line(7, { kind } as Partial<Hip4FillLine>), NOW);
    const sizes = sizesOf(counters);
    expect(sizes.classes.map((row) => [row.min, row.max, row.fills, row.contracts, row.notionalUsdc])).toEqual([
      [1, 1, 1, 1, 0.5],
      [2, 9, 1, 5, 2.5],
      [10, 99, 1, 50, 25],
      [100, 999, 1, 500, 250],
      [1000, null, 1, 5000, 2500],
    ]);
    expect([sizes.fills, sizes.contracts, sizes.notionalUsdc]).toEqual([5, 5556, 2778]);
    expect(counters.read(NOW)!.through).toBe(NOW - 1_000);
  });

  it('take a line once, however often it comes', () => {
    const counters = running();
    const one = line(3);
    counters.count(one, NOW);
    counters.count(one, NOW + 1_000);
    expect(sizesOf(counters).fills).toBe(1);
  });

  it('keep the hour in progress and the 23 before it', () => {
    const counters = running();
    const start = Math.floor(NOW / H) * H - 23 * H;
    counters.count(line(3, { time: start }), NOW);
    counters.count(line(3, { time: start - 1 }), NOW);
    expect(sizesOf(counters)).toMatchObject({ from: start, to: NOW, coveredMs: NOW - start, fills: 1, gaps: [] });
    // An hour later the first of them has left the window.
    expect(sizesOf(counters, NOW + H).fills).toBe(0);
  });
});

describe('the holes', () => {
  it('run from the newest line counted to the connection, and are taken out of the time covered', () => {
    const counters = running();
    counters.count(line(3, { time: NOW - 10 * 60_000 }), NOW - 10 * 60_000);
    counters.disconnected(NOW - 9 * 60_000);
    expect(sizesOf(counters, NOW - 5 * 60_000).gaps).toEqual([{ from: NOW - 10 * 60_000, to: null }]);
    counters.disconnected(NOW - 8 * 60_000);
    counters.connected(NOW - 4 * 60_000);
    const sizes = sizesOf(counters);
    expect(sizes.gaps).toEqual([{ from: NOW - 10 * 60_000, to: NOW - 4 * 60_000 }]);
    expect(sizes.coveredMs).toBe(sizes.to - sizes.from - 6 * 60_000);
  });

  it('are nothing before the first connection', () => {
    const counters = new Hip4SizeCounters();
    counters.restore(null, NOW);
    counters.disconnected(NOW - 1_000);
    expect(counters.read(NOW)).toBeNull();
    counters.connected(NOW);
    expect(sizesOf(counters)).toMatchObject({ gaps: [], coveredMs: 0 });
  });

  it('are bounded: past the bound the counting is said to start after the oldest', () => {
    const counters = running();
    const at = (i: number) => NOW - 3 * H + i * 2_000;
    for (let i = 0; i <= HIP4_SIZES_GAPS_MAX; i += 1) {
      counters.disconnected(at(i));
      counters.connected(at(i) + 1_000);
    }
    const sizes = sizesOf(counters);
    expect(sizes.gaps).toHaveLength(HIP4_SIZES_GAPS_MAX);
    expect(sizes.coveredMs).toBe(NOW - (at(0) + 1_000) - HIP4_SIZES_GAPS_MAX * 1_000);
  });
});

describe('a restart', () => {
  const before = () => {
    const counters = running();
    counters.count(line(3, { time: NOW - 60_000, tid: 900_001 }), NOW - 60_000);
    return stored(counters, NOW - 30_000);
  };

  it('keeps the counts and makes a hole of the time between', () => {
    const counters = new Hip4SizeCounters();
    counters.connected(NOW + 20_000);
    expect(counters.read(NOW + 20_000)).toBeNull();
    counters.restore(before(), NOW + 25_000);
    const sizes = sizesOf(counters, NOW + 30_000);
    expect(sizes.fills).toBe(1);
    expect(sizes.gaps).toEqual([{ from: NOW - 60_000, to: NOW + 20_000 }]);
    expect(counters.read(NOW + 30_000)!.beganInside).toBe(false);
  });

  it('counts once what arrived before the copy was read, and nothing the copy already holds', () => {
    const counters = new Hip4SizeCounters();
    counters.connected(NOW);
    counters.count(line(3, { time: NOW - 60_000, tid: 900_001 }), NOW + 10);
    counters.count(line(4, { time: NOW + 5 }), NOW + 10);
    counters.restore(before(), NOW + 20);
    expect(sizesOf(counters, NOW + 100)).toMatchObject({ fills: 2, contracts: 7 });
  });

  it('leaves the hole open while the new process has not connected', () => {
    const counters = new Hip4SizeCounters();
    counters.restore(before(), NOW);
    expect(sizesOf(counters, NOW + 60_000).gaps).toEqual([{ from: NOW - 60_000, to: null }]);
    counters.connected(NOW + 90_000);
    expect(sizesOf(counters, NOW + 100_000).gaps).toEqual([{ from: NOW - 60_000, to: NOW + 90_000 }]);
  });

  it('a second one keeps the earlier holes', () => {
    const first = new Hip4SizeCounters();
    first.connected(NOW);
    first.restore(before(), NOW);
    first.count(line(2, { time: NOW + 40_000 }), NOW + 40_000);
    const second = new Hip4SizeCounters();
    second.connected(NOW + 100_000);
    second.restore(stored(first, NOW + 50_000), NOW + 100_000);
    expect(sizesOf(second, NOW + 200_000).gaps).toEqual([
      { from: NOW - 60_000, to: NOW },
      // From the newest line counted, not from the save: nothing says the stream was followed after it.
      { from: NOW + 40_000, to: NOW + 100_000 },
    ]);
  });

  it('without a copy (first deployment) says since when it counts', () => {
    const counters = new Hip4SizeCounters();
    counters.connected(NOW);
    counters.restore(null, NOW);
    expect(counters.read(NOW + 5_000)).toMatchObject({ beganInside: true, sizes: { coveredMs: 5_000, gaps: [] } });
  });

  it('bounds the lines held back, and says the hole they leave', () => {
    const counters = new Hip4SizeCounters();
    counters.connected(NOW - H);
    for (let i = 0; i < HIP4_FEES_PENDING_MAX + 10; i += 1) counters.count(line(1, { time: NOW - 600_000 + i }), NOW);
    counters.restore(null, NOW);
    const sizes = sizesOf(counters);
    expect(sizes.fills).toBe(HIP4_FEES_PENDING_MAX);
    expect(sizes.gaps).toEqual([{ from: NOW - 600_000, to: NOW - 600_000 + 10 }]);
  });
});
