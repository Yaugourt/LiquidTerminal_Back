/**
 * The blocks of the Open interest tab, built from the recorded market reading (2026-11-21, 354 markets) and from
 * small hand-made markets and samples: totals and shares, the samples a change looks back to, group changes
 * over the markets present at both ends, a market listed after the window's start, zero and missing open
 * interest, concentration, movers and their floor, markets at their cap, and the states of every block.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

import { OI_MOVERS_LIST_SIZE, OI_SAMPLES_ACTIVE_S } from '../../../src/constants/perps.oi';
import { perpsOiSchema } from '../../../src/contracts/perps/oi';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import {
  buildOi,
  buildOiSamples,
  oiAtCap,
  oiByCategory,
  oiByDex,
  oiConcentration,
  oiLimits,
  oiMarkets,
  oiRibbon,
  oiSampleHours,
  oiSplit,
  pickLookbacks,
} from '../../../src/services/perps/perps.oi';
import { FUNDING_FLOOR_USD } from '../../../src/services/perps/perps.rows';
import { limitsCopy, limitsView } from '../../fixtures/perps/dex-limits';
import { limitsViewOf } from '../../../src/services/perps/perps.reference';
import { PERPS_LIMITS_STALE_AFTER_MS } from '../../../src/constants/perps.cache';
import { HOUR_MS, OI_AT, TO_HOUR, fullSnapshot, handSnapshot, market, samplesBy, sizeClassOf } from '../../fixtures/perps/oi-inputs';

const M = 1_000_000;
/** A snapshot with natives and HIP-3 markets, so every figure is complete. */
const hand = (markets: Parameters<typeof market>[1][] & Array<{ c: string }>) => handSnapshot(markets.map((m) => market(m.c, m)));
const build = (snapshot: Awaited<ReturnType<typeof handSnapshot>> | null, samples = null as ReturnType<typeof samplesBy> | null, now = OI_AT, limits: ReturnType<typeof limitsView> | null = null) =>
  perpsOiSchema.parse(JSON.parse(JSON.stringify(buildOi(snapshot, samples, now, limits))));

describe('the hours the table is read at', () => {
  it('are the hours around each look-back, oldest first, and never the hour in progress', () => {
    const hours = oiSampleHours(TO_HOUR);
    const offsets = hours.map((hour) => (hour - TO_HOUR) / HOUR_MS);
    expect(offsets).toEqual([-170, -169, -168, -167, -26, -25, -24, -23, -3, -2, -1]);
    expect(hours.every((hour) => hour < TO_HOUR)).toBe(true);
  });

  it('lays the rows out by market, ignores a row at another hour, and says nothing for an empty table', () => {
    const samples = buildOiSamples(
      [
        { market: 'B', dex: '', hourMs: TO_HOUR - 24 * HOUR_MS, oiUsd: 5, oiUnits: null, markPx: null },
        { market: 'A', dex: '', hourMs: TO_HOUR - HOUR_MS, oiUsd: 7, oiUnits: 2, markPx: 3.5 },
        { market: 'A', dex: '', hourMs: TO_HOUR - 77 * HOUR_MS, oiUsd: 9, oiUnits: 1, markPx: 9 },
      ],
      TO_HOUR,
      OI_AT
    );
    expect(samples.markets.map((entry) => entry.market)).toEqual(['A', 'B']);
    expect(samples.markets[0].oiUsd.filter((value) => value !== null)).toEqual([7]);
    expect(samples.markets[0].oiUnits.filter((value) => value !== null)).toEqual([2]);
    expect(samples.markets[0].markPx.filter((value) => value !== null)).toEqual([3.5]);
    expect(buildOiSamples([], TO_HOUR, OI_AT).markets).toEqual([]);
  });
});

describe('the sample a change looks back to', () => {
  const at = OI_AT; // 09:43:42
  const sample = (...offsets: number[]) => samplesBy([{ market: 'A', at: Object.fromEntries(offsets.map((offset) => [offset, 1 * M])) }]);

  it('is the row whose sample was read nearest to the moment: the hour before for 1 h, the same hour a day and a week back', () => {
    const picks = pickLookbacks(sample(-1, -24, -168), at);
    expect([picks['1h'].fromHourMs, picks['24h'].fromHourMs, picks['7d'].fromHourMs]).toEqual([TO_HOUR - HOUR_MS, TO_HOUR - 24 * HOUR_MS, TO_HOUR - 168 * HOUR_MS]);
    expect(Object.values(picks).map((pick) => pick.nearest)).toEqual([false, false, false]);
  });

  it('moves with the hour: early in the hour the 1 h change looks to the hour before the last', () => {
    expect(pickLookbacks(sample(-1, -2), TO_HOUR + 2 * 60_000)['1h'].fromHourMs).toBe(TO_HOUR - 2 * HOUR_MS);
    expect(pickLookbacks(sample(-1, -2), TO_HOUR + 50 * 60_000)['1h'].fromHourMs).toBe(TO_HOUR - HOUR_MS);
  });

  it('takes the neighbouring hour, flagged nearest, when the usual one is missing and the neighbour is within 90 minutes', () => {
    const picks = pickLookbacks(sample(-25, -167), at);
    expect(picks['24h']).toMatchObject({ fromHourMs: TO_HOUR - 25 * HOUR_MS, nearest: true });
    expect(picks['7d']).toMatchObject({ fromHourMs: TO_HOUR - 167 * HOUR_MS, nearest: true });
    // Both neighbours present: the one whose sample is nearer (08:55 is 49 minutes from 09:43, 10:55 is 71).
    expect(pickLookbacks(sample(-25, -23), at)['24h'].fromHourMs).toBe(TO_HOUR - 25 * HOUR_MS);
  });

  it('has no sample when no row is near enough, and every window is null for an empty table or none at all', () => {
    const picks = pickLookbacks(sample(-26), at);
    expect(picks['24h']).toEqual({ fromHourMs: null, nearest: false, startOi: null, startBooks: null });
    expect(pickLookbacks(buildOiSamples([], TO_HOUR, OI_AT), at)['1h'].fromHourMs).toBeNull();
    expect(pickLookbacks(null, at)['7d'].fromHourMs).toBeNull();
  });

  it('keeps each market\'s own figure, and leaves out a market with none at the hour (listed after it)', () => {
    const samples = samplesBy([
      { market: 'OLD', at: { [-24]: 4 * M } },
      { market: 'NEW', at: { [-1]: 1 * M } },
    ]);
    const picks = pickLookbacks(samples, at);
    expect(picks['24h'].startOi?.get('OLD')).toBe(4 * M);
    expect(picks['24h'].startOi?.has('NEW')).toBe(false);
  });
});

describe('the ribbon', () => {
  const natives = [
    { c: 'BTC', oi: 600 * M, v: 1200 * M },
    { c: 'ETH', oi: 300 * M, v: 150 * M },
    { c: 'NEWCOIN', oi: 50 * M, v: 10 * M },
    { c: 'ZERO', oi: 40 * M, v: 4 * M },
    { c: 'xyz:AAA', oi: 100 * M, v: 50 * M, d: 'xyz' },
  ];

  it('gives the totals, the shares and volume over open interest, as the Overview does', async () => {
    const snapshot = await hand(natives);
    const data = build(snapshot);
    const ribbon = data.ribbon.data!;
    expect(ribbon.all).toMatchObject({ markets: 5, withOi: 5, oiUsd: 1090 * M, share: null, volumeUsd: 1414 * M });
    expect(ribbon.all.volumeOverOi).toBeCloseTo(1414 / 1090, 10);
    expect(ribbon.native).toMatchObject({ markets: 4, oiUsd: 990 * M, volumeUsd: 1364 * M });
    expect(ribbon.native!.share).toBeCloseTo(990 / 1090, 10);
    expect(ribbon.hip3).toMatchObject({ markets: 1, oiUsd: 100 * M, volumeOverOi: 0.5 });
    expect(ribbon.all.oiUsd).toBe(snapshot.perps.totals.oiUsd.total);
    expect(data.ribbon.status).toBe('partial');
    expect(data.ribbon.reasons).toContain(PERPS_REASON.OI_SAMPLES_NO_COPY);
  });

  it('changes over the markets that have a figure at both ends: a market listed after the start is out, and says how many are in', async () => {
    const snapshot = await hand(natives);
    const samples = samplesBy([
      { market: 'BTC', at: { [-24]: 500 * M, [-168]: 600 * M, [-1]: 590 * M } },
      { market: 'ETH', at: { [-24]: 400 * M, [-168]: 200 * M, [-1]: 300 * M } },
      { market: 'ZERO', at: { [-24]: 0 } },
      { market: 'xyz:AAA', dex: 'xyz', at: { [-24]: 80 * M } },
    ]);
    const ribbon = build(snapshot, samples).ribbon;
    // BTC 600/500, ETH 300/400, ZERO 40/0, xyz:AAA 100/80: NEWCOIN has no figure then.
    expect(ribbon.data!.all.change24h).toEqual({ value: (600 + 300 + 40 + 100) / (500 + 400 + 0 + 80) - 1, markets: 4 });
    expect(ribbon.data!.native!.change24h).toEqual({ value: (600 + 300 + 40) / 900 - 1, markets: 3 });
    expect(ribbon.data!.hip3!.change24h).toEqual({ value: 100 / 80 - 1, markets: 1 });
    // A week back only BTC and ETH have a figure.
    expect(ribbon.data!.all.change7d).toEqual({ value: 900 / 800 - 1, markets: 2 });
    // The 24 h and 7 d windows are both covered: the ribbon says nothing is missing but the HIP-3 data it has none of.
    expect(ribbon.status).toBe('ok');
  });

  it('is null, not 0, when the window has no sample or the open interest then was nil, and the block says the table is warming', async () => {
    const snapshot = await hand(natives);
    const onlyZero = samplesBy([{ market: 'ZERO', at: { [-24]: 0, [-1]: 1 * M } }]);
    const ribbon = build(snapshot, onlyZero).ribbon;
    expect(ribbon.data!.all.change24h).toEqual({ value: null, markets: 1 });
    expect(ribbon.data!.all.change7d).toEqual({ value: null, markets: 0 });
    expect(ribbon.status).toBe('partial');
    expect(ribbon.reasons).toContain(PERPS_REASON.OI_SAMPLES_WARMING);
  });

  it('leaves the totals null without the HIP-3 copy, as the Overview does, and makes up no change for "all"', async () => {
    const snapshot = await hand(natives.filter((m) => !m.c.includes(':')));
    const samples = samplesBy([{ market: 'BTC', at: { [-24]: 500 * M, [-168]: 500 * M } }]);
    const ribbon = build(snapshot, samples).ribbon.data!;
    expect(ribbon.all).toMatchObject({ markets: null, withOi: null, oiUsd: null, volumeOverOi: null, change24h: { value: null, markets: 0 } });
    expect(ribbon.hip3).toBeNull();
    expect(ribbon.native!.oiUsd).toBe(990 * M);
    expect(ribbon.native!.share).toBeNull();
    // The natives alone are still compared: BTC is the one market with a figure a day back.
    expect(ribbon.native!.change24h).toEqual({ value: 600 / 500 - 1, markets: 1 });
  });

  it('counts a market with no open interest figure in the markets but not in the sums, and has no ratio over a total of 0', async () => {
    const snapshot = await handSnapshot([market('A', { oi: 0 }), market('xyz:B', { oi: 0, d: 'xyz' })]);
    const ribbon = oiRibbon(snapshot.perps, pickLookbacks(null, OI_AT));
    expect(ribbon.all).toMatchObject({ markets: 2, oiUsd: 0, volumeOverOi: null });
    expect(ribbon.all.change24h).toEqual({ value: null, markets: 0 });
  });
});

describe('on the recorded reading', () => {
  it('has the Overview\'s totals, 354 markets, and every block answers or says why not', async () => {
    const snapshot = await fullSnapshot();
    const data = build(snapshot);
    expect(data.seq).toBe(snapshot.seq);
    expect(data.ribbon.data!.all.oiUsd).toBe(snapshot.perps.totals.oiUsd.total);
    expect(data.ribbon.data!.all.markets).toBe(354);
    expect(data.markets.data!.rows).toHaveLength(354);
    expect(data.markets.data!.rows.every((row) => row.chg1h === null && row.chg24h === null && row.chg7d === null)).toBe(true);
    expect(data.limits).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_LIMITS_NOT_READ] });
    expect(data.movers).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_SAMPLES_NO_COPY] });
    for (const key of ['byDex', 'byCategory', 'concentration', 'atCap'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
  });

  it('shares sum to 1 over the markets, by DEX and by category', async () => {
    const { perps } = await fullSnapshot();
    const byDex = oiByDex(perps);
    expect(byDex.rows.reduce((sum, row) => sum + (row.share ?? 0), 0)).toBeCloseTo(1, 9);
    expect(byDex.rows[0].oiUsd as number).toBeGreaterThanOrEqual(byDex.rows[1].oiUsd as number);
    expect(byDex.rows[0].dex).toBe('native');
    expect(byDex.largestHip3!.share).toBeCloseTo((byDex.rows.find((row) => row.dex === byDex.largestHip3!.dex)!.oiUsd as number) / (perps.totals.oiUsd.hip3 as number), 12);
    const byCategory = oiByCategory(perps);
    expect(byCategory.rows.reduce((sum, row) => sum + (row.share ?? 0), 0)).toBeCloseTo(1, 9);
    expect(byCategory.rows.reduce((sum, row) => sum + (row.nativeOiUsd ?? 0) + (row.hip3OiUsd ?? 0), 0)).toBeCloseTo(perps.totals.oiUsd.total as number, 0);
    const crypto = byCategory.rows.find((row) => row.key === 'crypto')!;
    expect(crypto.hip3OiUsd).toBeGreaterThanOrEqual(0);
    expect(byCategory.outsideCrypto.oiUsd).toBeCloseTo((perps.totals.oiUsd.total as number) - (crypto.oiUsd as number), 0);
  });
});

describe('by DEX and by category', () => {
  it('gives each DEX its part of the whole and of the HIP-3 markets, the native entry has none of the second', async () => {
    const snapshot = await hand([
      { c: 'BTC', oi: 600 * M, v: 600 * M },
      { c: 'xyz:A', oi: 300 * M, v: 30 * M, d: 'xyz' },
      { c: 'flx:B', oi: 100 * M, v: 0, d: 'flx' },
    ]);
    const { rows, hip3, largestHip3, activeDexes } = oiByDex(snapshot.perps);
    expect(rows.map((row) => row.dex)).toEqual(['native', 'xyz', 'flx']);
    expect(rows[0]).toMatchObject({ share: 0.6, shareOfHip3: null, volumeOverOi: 1, fullName: 'Hyperliquid' });
    expect(rows[1]).toMatchObject({ share: 0.3, shareOfHip3: 0.75, volumeOverOi: 0.1 });
    expect(rows[2].volumeOverOi).toBe(0);
    expect(hip3).toEqual({ oiUsd: 400 * M, markets: 2 });
    expect(largestHip3).toEqual({ dex: 'xyz', share: 0.75 });
    expect(activeDexes).toBe(2);
  });

  it('puts a HIP-3 market with no category entry in "other", counts it, and keeps the native and HIP-3 parts apart', async () => {
    const snapshot = await handSnapshot([market('BTC', { oi: 600 * M }), market('xyz:A', { oi: 300 * M, d: 'xyz' }), market('xyz:B', { oi: 100 * M, d: 'xyz' })], { categories: true });
    const { rows, unclassified, outsideCrypto } = oiByCategory(snapshot.perps);
    const crypto = rows.find((row) => row.key === 'crypto')!;
    expect(crypto).toMatchObject({ markets: 1, oiUsd: 600 * M, nativeOiUsd: 600 * M, hip3OiUsd: 0 });
    expect(rows.map((row) => row.key)).toContain('other');
    expect(unclassified).toBeGreaterThanOrEqual(1);
    expect(outsideCrypto.oiUsd).toBe(400 * M);
    expect(outsideCrypto.share).toBeCloseTo(0.4, 12);
  });
});

describe('the concentration', () => {
  const markets = [
    { c: 'A', oi: 5_000 * M },
    { c: 'B', oi: 3_000 * M },
    { c: 'C', oi: 1_000 * M },
    { c: 'D', oi: 500 * M },
    { c: 'xyz:E', oi: 10 * M, d: 'xyz' },
    { c: 'xyz:F', oi: 0.5 * M, d: 'xyz' },
    { c: 'xyz:G', oi: 0, d: 'xyz' },
  ];

  it('ranks the markets and says how much the largest hold, the half of the total, the median and the cumulative steps', async () => {
    const { perps } = await hand(markets);
    const c = oiConcentration(perps);
    const total = 9_510.5 * M;
    expect(c).toMatchObject({ markets: 7, totalUsd: total, halfOfTotal: 1, median: 500 * M });
    expect(c.largest).toEqual({ id: 'A', oiUsd: 5_000 * M, share: (5_000 * M) / total });
    expect(c.next).toEqual({ id: 'B', oiUsd: 3_000 * M, share: (3_000 * M) / total });
    expect(c.cumulative.map((step) => step.k)).toEqual([1, 3, 5]);
    expect(c.cumulative[1]).toMatchObject({ oiUsd: 9_000 * M, native: 3, hip3: 0 });
    expect(c.cumulative[2]).toMatchObject({ native: 4, hip3: 1 });
  });

  it('puts every market in one size class, the classes hold the whole total, and a market of 0 is in the smallest', async () => {
    const { perps } = await hand(markets);
    const { sizeClasses, totalUsd } = oiConcentration(perps);
    expect(Object.fromEntries(sizeClasses.map((cls) => [cls.key, cls.markets]))).toEqual({ '1b+': 3, '100m-1b': 1, '10m-100m': 1, '1m-10m': 0, 'under-1m': 2 });
    expect(sizeClasses.reduce((sum, cls) => sum + cls.oiUsd, 0)).toBe(totalUsd);
    expect(sizeClassOf(10 * M)).toBe('10m-100m');
    expect(sizeClassOf(10 * M - 1)).toBe('1m-10m');
  });

  it('has the median of two markets and no share at all over nothing', async () => {
    const two = oiConcentration((await hand([{ c: 'A', oi: 4 * M }, { c: 'B', oi: 2 * M }])).perps);
    expect(two.median).toBe(3 * M);
    const none = oiConcentration((await hand([{ c: 'A', oi: 0 }])).perps);
    expect(none).toMatchObject({ markets: 1, totalUsd: 0, halfOfTotal: null, largest: { share: null }, next: null });
    expect(none.sizeClasses.every((cls) => cls.share === null)).toBe(true);
  });
});

describe('the movers', () => {
  const markets = [
    { c: 'BTC', oi: 1_000 * M },
    { c: 'UP', oi: 150 * M },
    { c: 'UPPER', oi: 300 * M },
    { c: 'DOWN', oi: 50 * M },
    { c: 'TINY', oi: 0.8 * M },
    { c: 'GROWN', oi: 20 * M },
    { c: 'FLAT', oi: 80 * M },
    { c: 'xyz:LISTED', oi: 70 * M, d: 'xyz' },
  ];
  const samples = () =>
    samplesBy([
      { market: 'BTC', at: { [-24]: 1_000 * M } },
      { market: 'UP', at: { [-24]: 100 * M } },
      { market: 'UPPER', at: { [-24]: 250 * M } },
      { market: 'DOWN', at: { [-24]: 100 * M } },
      // Under the floor now: out. And a market that started under the floor and grew past it: out too (the floor holds at both ends).
      { market: 'TINY', at: { [-24]: 10 * M } },
      { market: 'GROWN', at: { [-24]: 0.5 * M } },
      { market: 'FLAT', at: { [-24]: 80 * M } },
    ]);

  it('lists the largest rises and falls among the markets above the floor at both ends, the ones that have no figure then are out', async () => {
    const snapshot = await hand(markets);
    const movers = build(snapshot, samples()).movers.data!;
    expect(movers.floorUsd).toBe(FUNDING_FLOOR_USD);
    expect(movers.eligible).toBe(5);
    expect(movers.up.map((row) => row.id)).toEqual(['UP', 'UPPER']);
    expect(movers.up[0]).toEqual({ id: 'UP', name: 'UP', dex: null, oiUsd: 150 * M, oiBeforeUsd: 100 * M, change: 0.5, deltaUsd: 50 * M });
    expect(movers.down.map((row) => row.id)).toEqual(['DOWN']);
    expect(movers.down[0].change).toBe(-0.5);
  });

  it('breaks a tie on the larger market and then the id, and cuts the lists at their size', async () => {
    const many = Array.from({ length: OI_MOVERS_LIST_SIZE + 3 }, (_, index) => ({ c: `M${String(index).padStart(2, '0')}`, oi: (index % 2 === 0 ? 220 : 110) * M }));
    const snapshot = await hand(many);
    const movers = build(snapshot, samplesBy(many.map((m) => ({ market: m.c, at: { [-24]: m.oi / 1.1 } })))).movers.data!;
    expect(movers.up).toHaveLength(OI_MOVERS_LIST_SIZE);
    // Every change is +10 %: the larger markets come first, then by id.
    expect(movers.up.slice(0, 3).map((row) => row.id)).toEqual(['M00', 'M02', 'M04']);
  });

  it('is unavailable, not empty, while the table has no sample a day back', async () => {
    const snapshot = await hand(markets);
    const onlyHour = build(snapshot, samplesBy([{ market: 'BTC', at: { [-1]: 1_000 * M } }])).movers;
    expect(onlyHour).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_SAMPLES_WARMING] });
  });
});

describe('the positions / price split', () => {
  /** A market now: `units` at `price`. */
  const now = (c: string, units: number, price: number) => ({ c, oi: units * price, px: price });
  /** Its sample a day back: `units` at `price`. */
  const then = (id: string, units: number | null, price: number | null) => ({ market: id, at: { [-24]: (units ?? 1) * (price ?? 1) }, books: { [-24]: [units, price] as [number | null, number | null] } });
  const split = async (markets: Array<ReturnType<typeof now>>, sampled: Array<ReturnType<typeof then>>) => {
    const snapshot = await hand(markets);
    const block = build(snapshot, samplesBy(sampled)).split;
    return { block, window: block.data?.['24h'] ?? null, rows: snapshot.perps.rows };
  };

  it('adds up to the change in dollars, both signs, ranked by the absolute change', async () => {
    const { window, rows } = await split([now('UP', 120 * M, 1.5), now('DOWN', 40 * M, 2)], [then('UP', 100 * M, 1), then('DOWN', 100 * M, 3)]);
    expect(window?.rows.map((row) => row.id)).toEqual(['DOWN', 'UP']);
    const [down, up] = window?.rows ?? [];
    expect([up.positionsUsd, up.priceUsd, up.deltaUsd]).toEqual([30 * M, 50 * M, 80 * M]);
    expect([down.positionsUsd, down.priceUsd, down.deltaUsd]).toEqual([-120 * M, -100 * M, -220 * M]);
    for (const row of window?.rows ?? []) {
      const before = row.id === 'UP' ? 100 * M * 1 : 100 * M * 3;
      expect(row.positionsUsd + row.priceUsd).toBeCloseTo((rows.find((m) => m.id === row.id)?.oiUsd as number) - before, 3);
    }
    expect([window?.positionsUsd, window?.priceUsd, window?.compared, window?.leftOut]).toEqual([-90 * M, -50 * M, 2, 0]);
  });

  it('gives the whole change to the price when no unit moved, and to positions when the price did not', async () => {
    const { window } = await split([now('PX', 10 * M, 3), now('POS', 30 * M, 2)], [then('PX', 10 * M, 2), then('POS', 10 * M, 2)]);
    expect(window?.rows.map((row) => [row.id, row.positionsUsd, row.priceUsd])).toEqual([['POS', 40 * M, 0], ['PX', 0, 10 * M]]);
  });

  it('leaves out, and counts, a market with no sample or no units or price then', async () => {
    const { window } = await split(
      [now('IN', 2 * M, 1), now('NEW', 9 * M, 1), now('NOUNITS', 9 * M, 1), now('NOPRICE', 9 * M, 1)],
      [then('IN', 1 * M, 1), then('NOUNITS', null, 1), then('NOPRICE', 1 * M, null)]
    );
    expect(window?.rows.map((row) => row.id)).toEqual(['IN']);
    expect([window?.compared, window?.leftOut]).toEqual([1, 3]);
  });

  it('leaves out a market with no open interest now, and keeps the ten largest with the sums over all', async () => {
    const markets = Array.from({ length: 13 }, (_, i) => now(`M${i}`, (i + 2) * M, 1));
    const snapshot = await hand(markets);
    const perps = { ...snapshot.perps, rows: snapshot.perps.rows.map((row) => (row.id === 'M12' ? { ...row, oiUsd: null } : row)) };
    const window = oiSplit(perps, pickLookbacks(samplesBy(markets.map((m) => then(m.c, 1 * M, 1))), OI_AT))['24h'];
    expect([window?.compared, window?.leftOut, window?.rows.length]).toEqual([12, 1, 10]);
    expect(window?.rows[0].id).toBe('M11');
    expect(window?.positionsUsd).toBe(78 * M);
  });

  it('is null for a window with no sample (the block is partial), and unavailable with no sample at all', async () => {
    const { block } = await split([now('A', 2 * M, 1)], [then('A', 1 * M, 1)]);
    expect(block.status).toBe('partial');
    expect(block.reasons).toContain(PERPS_REASON.OI_SAMPLES_WARMING);
    expect([block.data?.['1h'], block.data?.['7d']]).toEqual([null, null]);
    const empty = build(await hand([now('A', 2 * M, 1)]), samplesBy([])).split;
    expect([empty.status, empty.data]).toEqual(['unavailable', null]);
  });
});

describe('the markets at their cap', () => {
  it('lists the markets at it, then the HIP-3 markets closest to theirs, with the room left', async () => {
    const { perps } = await fullSnapshot();
    const cap = oiAtCap(perps);
    expect(cap.count).toBe(perps.atCap!.count);
    expect(cap.rows.slice(0, cap.count).every((row) => row.atCap === true)).toBe(true);
    const closest = cap.rows.slice(cap.count);
    expect(closest.length).toBeLessThanOrEqual(20);
    expect(closest.every((row) => row.atCap !== true && row.capUsedPct !== null)).toBe(true);
    expect(closest.map((row) => row.capUsedPct)).toEqual([...closest.map((row) => row.capUsedPct)].sort((a, b) => (b as number) - (a as number)));
    const first = closest[0];
    expect(first.roomUsd).toBe(Math.max((first.capUsd as number) - (first.oiUsd as number), 0));
    expect(cap.pressure.reduce((sum, cls) => sum + cls.markets, 0)).toBe(perps.rows.filter((row) => row.capUsd !== null && row.capUsd > 0 && row.capUsedPct !== null).length);
    expect(cap.aboveHalf).toBe(perps.rows.filter((row) => (row.capUsedPct ?? 0) >= 50).length);
  });

  it('is unavailable without the caps copy, which the block says, and the cap fields of every market are null', async () => {
    const snapshot = await handSnapshot([market('BTC'), market('xyz:A', { d: 'xyz' })]);
    const data = build(snapshot);
    expect(data.atCap).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.CAPS_NO_COPY] });
    expect(data.markets.status).toBe('partial');
    expect(data.markets.data!.rows.every((row) => row.capUsd === null && row.capUsedPct === null && row.atCap === null)).toBe(true);
    expect(data.byDex.status).toBe('partial');
  });
});

describe('every market', () => {
  it('has its change over each window, null where the market has no figure or no sample, sorted by open interest', async () => {
    const snapshot = await hand([
      { c: 'A', oi: 200 * M },
      { c: 'B', oi: 100 * M },
      { c: 'xyz:C', oi: 50 * M, d: 'xyz' },
      { c: 'D', oi: 10 * M },
    ]);
    const samples = samplesBy([
      { market: 'A', at: { [-1]: 190 * M, [-24]: 100 * M, [-168]: 400 * M } },
      { market: 'B', at: { [-1]: 100 * M, [-24]: 0 } },
      { market: 'xyz:C', dex: 'xyz', at: { [-1]: 50 * M } },
    ]);
    const rows = oiMarkets(snapshot.perps, pickLookbacks(samples, OI_AT)).rows;
    expect(rows.map((row) => row.id)).toEqual(['A', 'B', 'xyz:C', 'D']);
    expect(rows[0]).toMatchObject({ chg1h: 200 / 190 - 1, chg24h: 1, chg7d: -0.5, share: 200 / 360 });
    // A nil open interest then gives no change (a division by 0), a market with no row at the hour gives none.
    expect(rows[1]).toMatchObject({ chg1h: 0, chg24h: null, chg7d: null });
    expect(rows[2]).toMatchObject({ chg1h: 0, chg24h: null });
    expect(rows[3]).toMatchObject({ chg1h: null, chg24h: null, chg7d: null });
    expect(rows[0].volumeOverOi).toBeCloseTo(5_000_000 / (200 * M), 12);
  });

  it('has no open interest for a market that has none, and sorts it last', async () => {
    const snapshot = await handSnapshot([market('A', { oi: 1 * M }), market('B', { oi: 3 * M })]);
    const nullOi = { ...snapshot.perps, rows: snapshot.perps.rows.map((row) => (row.id === 'B' ? { ...row, oiUsd: null } : row)) };
    const rows = oiMarkets(nullOi, pickLookbacks(null, OI_AT)).rows;
    expect(rows.map((row) => row.id)).toEqual(['A', 'B']);
    expect(rows[1]).toMatchObject({ oiUsd: null, volumeOverOi: null, share: null });
  });
});

describe('the DEX limits', () => {
  it('give each active DEX its cap and how much of it is used, the most used first, and leave out a DEX with no tradable market', async () => {
    const snapshot = await fullSnapshot();
    const { rows } = oiLimits(snapshot.perps, limitsView(OI_AT - 60_000));
    const byDex = new Map(snapshot.perps.byDex.map((entry) => [entry.dex, entry]));
    // The recorded reading has four active DEXes; the other six of the copy have no market and are not on the page.
    expect(rows.map((row) => row.dex).sort()).toEqual(['io', 'mkts', 'para', 'xyz']);
    for (const row of rows) {
      const live = byDex.get(row.dex)!;
      expect(row.oiUsd).toBe(live.oiUsd);
      expect(row.usedPct).toBeCloseTo(((live.oiUsd as number) / row.totalOiCapUsd) * 100, 9);
      expect(row.roomUsd).toBeCloseTo(Math.max(0, row.totalOiCapUsd - (live.oiUsd as number)), 3);
      expect(row.markets).toBe(live.markets);
      expect(row.fullName).toBe(live.fullName);
    }
    expect(rows.map((row) => row.usedPct as number)).toEqual([...rows.map((row) => row.usedPct as number)].sort((a, b) => b - a));
    expect(rows.find((row) => row.dex === 'xyz')).toMatchObject({ totalOiCapUsd: 10_000_000_000, maxTransferUsd: 3_000_000_000, marketsWithCap: expect.any(Number) });
  });

  it('are ok with a fresh copy, stale past three passes of the loop with the reason, and unavailable with none', async () => {
    const snapshot = await fullSnapshot();
    const fresh = build(snapshot, null, OI_AT, limitsView(OI_AT - 60_000));
    expect(fresh.limits).toMatchObject({ status: 'ok', reasons: [], readAt: OI_AT - 60_000, source: expect.arrayContaining(['hypedexer']) });
    const old = OI_AT - PERPS_LIMITS_STALE_AFTER_MS - 1;
    const stale = build(snapshot, null, OI_AT, limitsView(old));
    expect(stale.limits).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.OI_LIMITS_STALE] });
    expect(stale.limits.data!.rows).toHaveLength(4);
    expect(build(snapshot).limits).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_LIMITS_NOT_READ] });
  });

  it('are stale when one DEX stays old although the pass is recent, and partial when a DEX that has caps has no ceiling', async () => {
    const snapshot = await fullSnapshot();
    const copy = limitsCopy(OI_AT - 60_000);
    copy.dexes.xyz.readAt = OI_AT - PERPS_LIMITS_STALE_AFTER_MS - 1;
    expect(build(snapshot, null, OI_AT, limitsViewOf(copy)).limits.status).toBe('stale');
    const missing = limitsCopy(OI_AT - 60_000);
    delete missing.dexes.io;
    missing.missing = ['io'];
    const data = build(snapshot, null, OI_AT, limitsViewOf(missing));
    expect(data.limits).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_LIMITS_DEX_MISSING] });
    expect(data.limits.data!.rows.map((row) => row.dex).sort()).toEqual(['mkts', 'para', 'xyz']);
  });

  it('keeps the usage null, never 0, for a market list that has no HIP-3 side, and does not touch the other blocks', async () => {
    const snapshot = await hand([{ c: 'BTC', oi: 600 * M }]);
    const view = limitsView(OI_AT - 60_000);
    const { rows } = oiLimits(snapshot.perps, view);
    // Without the HIP-3 market copy no DEX can be told apart from a halted one: every DEX of the limits copy is listed.
    expect(rows).toHaveLength(Object.keys(limitsCopy(0).dexes).length);
    expect(rows.every((row) => row.oiUsd === null && row.usedPct === null && row.roomUsd === null)).toBe(true);
    const data = build(snapshot, null, OI_AT, view);
    expect(data.limits.status).toBe('partial');
    expect(data.ribbon.status).toBe(build(snapshot).ribbon.status);
    expect(data.atCap).toEqual(build(snapshot).atCap);
  });
});

describe('the states of the blocks', () => {
  const stamped = (readAt: number) => samplesBy([{ market: 'A', at: { [-1]: 1 * M, [-24]: 1 * M, [-168]: 1 * M } }], TO_HOUR, readAt);

  it('are ok with a fresh copy that covers every window', async () => {
    const snapshot = await hand([{ c: 'A' }, { c: 'xyz:B', d: 'xyz' }]);
    const data = build(snapshot, stamped(OI_AT - 30_000));
    expect(data.ribbon).toMatchObject({ status: 'ok', reasons: [] });
    expect(data.movers.status).toBe('ok');
    expect(data.windows).toEqual({
      '1h': { fromHourMs: TO_HOUR - HOUR_MS, nearest: false },
      '24h': { fromHourMs: TO_HOUR - 24 * HOUR_MS, nearest: false },
      '7d': { fromHourMs: TO_HOUR - 168 * HOUR_MS, nearest: false },
    });
  });

  it('are stale when the copy is older than two of its periods, and the reason is there', async () => {
    const snapshot = await hand([{ c: 'A' }, { c: 'xyz:B', d: 'xyz' }]);
    const old = OI_AT - (2 * OI_SAMPLES_ACTIVE_S + 60) * 1000;
    const data = build(snapshot, stamped(old));
    expect(data.ribbon).toMatchObject({ status: 'stale', readAt: old });
    expect(data.ribbon.reasons).toEqual([PERPS_REASON.OI_SAMPLES_STALE]);
  });

  it('say the table is warming for an empty table, with the live figures still there', async () => {
    const snapshot = await hand([{ c: 'A' }, { c: 'xyz:B', d: 'xyz' }]);
    const data = build(snapshot, buildOiSamples([], TO_HOUR, OI_AT - 30_000));
    expect(data.ribbon).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_SAMPLES_WARMING] });
    expect(data.ribbon.data!.all.oiUsd).not.toBeNull();
    expect(data.movers).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.OI_SAMPLES_WARMING] });
  });

  it('are all unavailable with no market snapshot, and the answer says it has none', () => {
    const data = build(null, null);
    expect(data.seq).toBeNull();
    for (const key of ['ribbon', 'byDex', 'byCategory', 'concentration', 'movers', 'atCap', 'limits', 'markets'] as const) expect([key, data[key].status, data[key].data]).toEqual([key, 'unavailable', null]);
  });

  it('is partial without the categories copy for by-category, unavailable', async () => {
    const snapshot = await handSnapshot([market('A'), market('xyz:B', { d: 'xyz' })]);
    expect(build(snapshot).byCategory).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.CATEGORIES_NO_COPY] });
  });
});
