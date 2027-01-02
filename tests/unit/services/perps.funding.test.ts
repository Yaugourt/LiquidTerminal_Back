/**
 * The blocks of the Funding tab, built from a snapshot and a pass over the hourly table: the live figures
 * against the Overview's own (one way of computing each) and against the values the validated mockup printed,
 * the history figures on hand-made digests (coverage, basis, flips), and every combination of missing inputs
 * against the contract, a null never turned into a 0.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { FUNDING_COVERAGE_FLOOR, FUNDING_FLIPS_LIST_SIZE, FUNDING_LIST_SIZE, FUNDING_PAID_TOP, FUNDING_PAIR_PRICE_TOLERANCE } from '../../../src/constants/perps.funding';
import { perpsFundingSchema, type FundingDigest, type FundingMarketDigest } from '../../../src/contracts/perps/funding';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import {
  buildFunding,
  fundingAverages,
  fundingCuts,
  fundingFlips,
  fundingHeadline,
  fundingLists,
  fundingPaid,
  fundingPairs,
} from '../../../src/services/perps/perps.funding';
import { buildOverview } from '../../../src/services/perps/perps.overview';
import { FUNDING_FLOOR_USD, groupStats } from '../../../src/services/perps/perps.rows';
import {
  FUNDING_AT,
  digestOf,
  fullSnapshot,
  fullyCovered,
  handSnapshot,
  market,
  windowDigest,
} from '../../fixtures/perps/funding-inputs';

describe('the live blocks on the full reading of 2026-11-21', () => {
  let snapshot: Awaited<ReturnType<typeof fullSnapshot>>;
  beforeAll(async () => {
    snapshot = await fullSnapshot();
  });

  it('gives the same figures as the Overview, which the mockup printed: average -2.5 %, without SOXL +0.4 %, the median leads, effect -3.0 points', () => {
    const headline = fundingHeadline(snapshot.perps, FUNDING_AT);
    const overview = buildOverview(snapshot, null, FUNDING_AT).funding.data!;
    expect(headline.all).toEqual(overview.all);
    expect(headline.native).toEqual(overview.native);
    expect(headline.hip3).toEqual(overview.hip3);
    expect([headline.longsPay, headline.shortsPay, headline.atZero]).toEqual([overview.longsPay, overview.shortsPay, overview.atZero]);
    expect(headline.all.stats).toMatchObject({ n: 354, flip: true, headKind: 'med', influencer: { id: 'xyz:SOXL' } });
    expect(headline.all.stats.avg).toBeCloseTo(-2.54, 2);
    expect(headline.all.stats.influencer?.without).toBeCloseTo(0.42, 2);
    expect(headline.all.stats.head).toBeCloseTo(1.44, 2);
    expect(headline.effectPts).toBeCloseTo(-2.96, 2);
    expect(headline.nextPaymentAt).toBe(Date.UTC(2026, 10, 21, 10, 0, 0));
  });

  it('gives the average AND the median of each scope, the native and HIP-3 averages made as the all-markets one is (weighted by open interest)', () => {
    const headline = fundingHeadline(snapshot.perps, FUNDING_AT);
    expect(headline.native?.stats).toMatchObject({ n: 179, headKind: 'med' });
    expect(headline.hip3?.stats).toMatchObject({ n: 175, headKind: 'med' });
    expect(headline.native?.stats.avg).toBeCloseTo(0.795, 3);
    expect(headline.native?.stats.med).toBeCloseTo(1.445, 3);
    expect(headline.hip3?.stats.avg).toBeCloseTo(-6.992, 3);
    expect(headline.hip3?.stats.med).toBeCloseTo(5.475, 3);
    // The same definition as `all`: the mean of the annual rates weighted by open interest, over the markets of the scope.
    const weighted = (scope: (dex: string | null) => boolean): number => {
      const rows = snapshot.perps.rows.filter((row) => scope(row.dex) && row.fundingYr !== null && row.oiUsd !== null && row.oiUsd > 0);
      return rows.reduce((sum, row) => sum + (row.fundingYr as number) * (row.oiUsd as number), 0) / rows.reduce((sum, row) => sum + (row.oiUsd as number), 0);
    };
    expect(headline.all.stats.avg).toBeCloseTo(weighted(() => true), 6);
    expect(headline.native?.stats.avg).toBeCloseTo(weighted((dex) => dex === null), 6);
    expect(headline.hip3?.stats.avg).toBeCloseTo(weighted((dex) => dex !== null), 6);
  });

  it('counts who pays and shares it over the markets that have a rate', () => {
    const headline = fundingHeadline(snapshot.perps, FUNDING_AT);
    expect(headline).toMatchObject({ withRate: 354, longsPay: 237, shortsPay: 116, atZero: 1, skipped: 0 });
    expect(headline.shares.longsPay).toBeCloseTo(237 / 354, 10);
    expect((headline.shares.longsPay as number) + (headline.shares.shortsPay as number) + (headline.shares.atZero as number)).toBeCloseTo(1, 10);
  });

  it('lists the ten highest and ten lowest rates among the markets with $1 M of open interest, the Overview lists being their first five', () => {
    const lists = fundingLists(snapshot.perps);
    const overview = snapshot.perps.funding;
    expect(lists.floorUsd).toBe(FUNDING_FLOOR_USD);
    expect(lists.eligible).toBe(overview.eligible);
    expect(lists.highest).toHaveLength(FUNDING_LIST_SIZE);
    expect(lists.lowest).toHaveLength(FUNDING_LIST_SIZE);
    expect(lists.highest.slice(0, 5)).toEqual(overview.highest);
    expect(lists.lowest.slice(0, 5)).toEqual(overview.lowest);
    expect(lists.highest[0].id).toBe('xyz:PURRDAT');
    for (const row of [...lists.highest, ...lists.lowest]) expect(row.oiUsd as number).toBeGreaterThanOrEqual(FUNDING_FLOOR_USD);
    const yr = lists.highest.map((row) => row.fundingYr as number);
    expect(yr).toEqual([...yr].sort((a, b) => b - a));
    const low = lists.lowest.map((row) => row.fundingYr as number);
    expect(low).toEqual([...low].sort((a, b) => a - b));
  });

  it('counts the dollars a day with the sign of the rate: longs pay on a positive one', () => {
    const paid = fundingPaid(snapshot.perps);
    expect(paid).toMatchObject({ approx: true, approxReason: 'OI_AT_MARK', markets: 354 });
    expect(paid.longsPayUsd).toBeCloseTo(1_490_547.65, 1);
    expect(paid.shortsPayUsd).toBeCloseTo(2_188_484.52, 1);
    expect(paid.largest).toEqual(paid.rows[0]);
    expect(paid.largest?.id).toBe('xyz:SOXL');
    expect((paid.largest as { usd: number }).usd).toBeLessThan(0);
    // The two sides are what the signed rows add up to, to the cent.
    const signed = paid.rows.reduce((sum, row) => sum + row.usd, 0);
    expect((paid.longsPayUsd as number) - (paid.shortsPayUsd as number)).toBeCloseTo(signed, 4);
    const row = (id: string) => snapshot.perps.rows.find((r) => r.id === id)!;
    const btc = paid.rows.find((r) => r.id === 'BTC')!;
    expect(btc.usd).toBeCloseTo((row('BTC').fundingRate as number) * 24 * (row('BTC').oiUsd as number), 6);
    const sizes = paid.rows.map((r) => Math.abs(r.usd));
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    const top = sizes.slice(0, FUNDING_PAID_TOP).reduce((a, b) => a + b, 0);
    expect(paid.topShare).toBeCloseTo(top / sizes.reduce((a, b) => a + b, 0), 10);
  });

  it('finds the same asset on several venues, leaves out the two tickers that are not one asset, and ranks the pairs that count first', () => {
    const pairs = fundingPairs(snapshot.perps);
    expect(pairs).toMatchObject({ floorUsd: FUNDING_FLOOR_USD, priceTolerance: FUNDING_PAIR_PRICE_TOLERANCE, tickers: 24, aboveFloor: 4 });
    // STX is a native token at $0.24 and a stock at $465; ANTH is $87 on one venue and $1,531 on the other.
    expect(pairs.rejected).toEqual(['ANTH', 'STX']);
    expect(pairs.rows).toHaveLength(22);
    expect(pairs.rows.slice(0, 4).map((pair) => pair.ticker).sort()).toEqual(['NBIS', 'NVDA', 'SNDK', 'TTWO']);
    expect(pairs.rows.slice(0, 4).every((pair) => pair.aboveFloor)).toBe(true);
    expect(pairs.rows.slice(4).every((pair) => !pair.aboveFloor)).toBe(true);
    const sndk = pairs.rows.find((pair) => pair.ticker === 'SNDK')!;
    expect(sndk.high.id).toBe('io:SNDK');
    expect(sndk.low.id).toBe('xyz:SNDK');
    expect(sndk.spread).toBeCloseTo(sndk.high.fundingRate - sndk.low.fundingRate, 12);
    expect(sndk.gapYr).toBeCloseTo(sndk.high.fundingYr - sndk.low.fundingYr, 8);
    expect(sndk.thinOiUsd).toBe(Math.min(sndk.high.oiUsd, sndk.low.oiUsd));
    for (const pair of pairs.rows) expect(pair.spread).toBeGreaterThanOrEqual(0);
    expect(pairs.rows.every((pair) => pair.listings === 2)).toBe(true);
  });

  it('cuts by DEX and by category, each market in exactly one group, with the statistics of each group', () => {
    const cuts = fundingCuts(snapshot.perps);
    expect(cuts.byDex.map((row) => row.key).sort()).toEqual(['io', 'mkts', 'native', 'para', 'xyz']);
    expect(cuts.byDex.reduce((sum, row) => sum + row.markets, 0)).toBe(354);
    expect(cuts.byCategory!.reduce((sum, row) => sum + row.markets, 0)).toBe(354);
    const native = cuts.byDex.find((row) => row.key === 'native')!;
    expect(native.markets).toBe(179);
    expect(native.stats).toEqual(fundingHeadline(snapshot.perps, FUNDING_AT).native!.stats);
    expect(native.longsPay).toBe(131);
    const ois = cuts.byDex.map((row) => row.oiUsd as number);
    expect(ois).toEqual([...ois].sort((a, b) => b - a));
    expect(cuts.byCategory!.map((row) => row.key)).toEqual(expect.arrayContaining(['crypto', 'stocks', 'commodities', 'indices', 'fx', 'other']));
    const stocks = cuts.byCategory!.find((row) => row.key === 'stocks')!;
    expect(stocks.stats).toEqual(groupStats(snapshot.perps.rows.filter((row) => row.category === 'stocks'), (row) => row.fundingYr, (row) => row.oiUsd).stats);
  });
});

describe('the live blocks on markets made by hand', () => {
  it('leaves a market with no rate or no open interest out of the figures and never divides by a zero open interest', async () => {
    const snapshot = await handSnapshot([
      market('AAA', { f: 0.00001, oi: 1_000_000 }),
      market('BBB', { f: -0.00002, oi: 500_000 }),
      market('CCC', { f: 0, oi: 1_000_000 }),
      market('DDD', { f: 0.00003, oi: 0 }),
    ]);
    const perps = snapshot.perps;
    const paid = fundingPaid(perps);
    // DDD has a rate and a zero open interest: it is a market that moves nothing, in the figures with 0 dollars.
    expect(paid.rows.map((row) => [row.id, Math.round(row.usd)]).sort()).toEqual([['AAA', 240], ['BBB', -240], ['CCC', 0], ['DDD', 0]]);
    expect(paid.longsPayUsd).toBeCloseTo(240, 6);
    expect(paid.shortsPayUsd).toBeCloseTo(240, 6);
    const headline = fundingHeadline(perps, FUNDING_AT);
    expect(headline).toMatchObject({ withRate: 4, longsPay: 2, shortsPay: 1, atZero: 1 });
    expect(Object.values(headline.shares).every((share) => share !== null && Number.isFinite(share))).toBe(true);
    expect(headline.all.markets).toBe(4);
    expect(Number.isFinite(headline.all.stats.avg as number)).toBe(true);
    // A zero-weight market has no weight in the average: the average is of the three that have one.
    expect(headline.all.stats.avg).toBeCloseTo(((0.00001 * 1_000_000 - 0.00002 * 500_000) / 2_500_000) * 8760 * 100, 8);
  });

  it('answers with nulls and empty lists when no market has a rate', async () => {
    const snapshot = await handSnapshot([market('AAA', { f: 0, oi: 0 })]);
    const perps = { ...snapshot.perps, rows: snapshot.perps.rows.map((row) => ({ ...row, fundingRate: null, fundingYr: null })) };
    expect(fundingPaid(perps)).toMatchObject({ markets: 0, longsPayUsd: null, shortsPayUsd: null, largest: null, topShare: null, rows: [] });
    expect(fundingLists(perps)).toMatchObject({ eligible: 0, highest: [], lowest: [] });
  });

  it('reports a total of 0 dollars as a figure, and topShare as null when nothing moves', async () => {
    const snapshot = await handSnapshot([market('AAA', { f: 0 }), market('BBB', { f: 0 })]);
    const paid = fundingPaid(snapshot.perps);
    expect(paid).toMatchObject({ markets: 2, longsPayUsd: 0, shortsPayUsd: 0, topShare: null });
  });

  it('pairs a native market with a HIP-3 one at the same price, and compares the deep listings when two have the floor', async () => {
    const snapshot = await handSnapshot([
      market('HYPE', { f: 0.00002, oi: 5_000_000 }),
      market('xyz:HYPE', { f: -0.00001, oi: 3_000_000 }),
      market('flx:hype', { f: 0.00009, oi: 40_000 }),
      market('FOO', { f: 0.00001, oi: 2_000_000 }),
    ]);
    const pairs = fundingPairs(snapshot.perps);
    expect(pairs.tickers).toBe(1);
    expect(pairs.rows).toHaveLength(1);
    const pair = pairs.rows[0];
    // The thin listing has the highest rate of the three but not the floor: the pair is the two that have it.
    expect(pair).toMatchObject({ ticker: 'HYPE', listings: 3, aboveFloor: true });
    expect([pair.high.id, pair.low.id]).toEqual(['HYPE', 'xyz:HYPE']);
    expect(pair.spread).toBeCloseTo(0.00003, 12);
    expect(pair.thinOiUsd).toBeCloseTo(3_000_000, 4);
  });

  it('falls back to all the listings, flagged below the floor, when fewer than two have it', async () => {
    const snapshot = await handSnapshot([market('xyz:AAA', { f: 0.00002, oi: 5_000_000 }), market('io:AAA', { f: -0.00001, oi: 40_000 })]);
    const pair = fundingPairs(snapshot.perps).rows[0];
    expect(pair).toMatchObject({ ticker: 'AAA', aboveFloor: false });
    expect(pair.thinOiUsd).toBeCloseTo(40_000, 4);
  });

  it('does not pair a market with itself, a listing with no rate or no mark, or two prices that are not one asset', async () => {
    const snapshot = await handSnapshot([
      market('xyz:AAA', { f: 0.00002 }),
      market('io:AAA', { f: null as unknown as number }),
      market('xyz:BBB', { f: 0.00002, px: 100 }),
      market('io:BBB', { f: -0.00001, px: 111 }),
      market('xyz:CCC', { f: 0.00002, px: 100 }),
      market('io:CCC', { f: -0.00001, px: 109 }),
    ]);
    const pairs = fundingPairs(snapshot.perps);
    // 9 % apart is one asset, 11 % is not (the bound is 10 %).
    expect(pairs.rows.map((pair) => pair.ticker)).toEqual(['CCC']);
    expect(pairs.rejected).toEqual(['BBB']);
    expect(pairs.tickers).toBe(2);
  });

  it('orders the pairs that count first, then by the size of the gap', async () => {
    const snapshot = await handSnapshot([
      market('xyz:SMALL', { f: 0.00009, oi: 10_000 }),
      market('io:SMALL', { f: 0, oi: 10_000 }),
      market('xyz:NARROW', { f: 0.00002, oi: 2_000_000 }),
      market('io:NARROW', { f: 0.00001, oi: 2_000_000 }),
      market('xyz:WIDE', { f: 0.00005, oi: 2_000_000 }),
      market('io:WIDE', { f: -0.00005, oi: 2_000_000 }),
    ]);
    expect(fundingPairs(snapshot.perps).rows.map((pair) => pair.ticker)).toEqual(['WIDE', 'NARROW', 'SMALL']);
  });
});

describe('the averages', () => {
  const rows = (markets: FundingMarketDigest[]) => digestOf(markets);

  it('is the mean of the hourly rates, with its coverage and what the hours were made of', async () => {
    const snapshot = await handSnapshot([market('AAA')]);
    const averages = fundingAverages(snapshot.perps, rows([fullyCovered('AAA', 'paid', { rate: 0.00001 })]));
    const row = averages.rows[0];
    expect(row['24h']).toEqual({ avg: 0.00001, avgYr: expect.closeTo(0.00001 * 8760 * 100, 8), coverage: 1, hours: 24, basis: 'paid' });
    expect(row['7d']).toMatchObject({ coverage: 1, hours: 168, basis: 'paid' });
    expect(row['30d'].avg).toBeCloseTo(0.00001, 12);
    expect(averages.coverageFloor).toBe(FUNDING_COVERAGE_FLOOR);
    expect(averages.windows['30d']).toEqual({ hours: 720, qualified: 1, basis: 'paid' });
  });

  it('says sampled, paid or mixed per figure and for the window as a whole', async () => {
    const snapshot = await handSnapshot([market('AAA'), market('BBB'), market('CCC')]);
    const averages = fundingAverages(snapshot.perps, rows([fullyCovered('AAA', 'paid'), fullyCovered('BBB', 'sampled'), fullyCovered('CCC', 'mixed')]));
    const basis = (id: string) => averages.rows.find((row) => row.id === id)!['7d'].basis;
    expect([basis('AAA'), basis('BBB'), basis('CCC')]).toEqual(['paid', 'sampled', 'mixed']);
    expect(averages.windows['7d'].basis).toBe('mixed');
    const onlySampled = fundingAverages(snapshot.perps, rows([fullyCovered('AAA', 'sampled'), fullyCovered('BBB', 'sampled')]));
    expect(onlySampled.windows['7d'].basis).toBe('sampled');
  });

  it('shows a figure from 80 % of the hours and not before, and gives the coverage either way', async () => {
    const snapshot = await handSnapshot([market('AAA')]);
    const cell = (hours: number, window: '24h' | '7d' | '30d') =>
      fundingAverages(snapshot.perps, rows([{ market: 'AAA', '24h': windowDigest(24), '7d': windowDigest(168), '30d': windowDigest(720), [window]: windowDigest(hours, { rate: 0.00002 }) }])).rows[0][window];
    // 80 % of 24 h is 19.2 hours: 20 pass, 19 do not. 80 % of 7 d is 134.4: 135 pass. 80 % of 30 d is exactly 576.
    expect(cell(20, '24h').avg).toBeCloseTo(0.00002, 12);
    expect(cell(19, '24h')).toMatchObject({ avg: null, avgYr: null, hours: 19, basis: 'sampled' });
    expect(cell(19, '24h').coverage).toBeCloseTo(19 / 24, 12);
    expect(cell(134, '7d').avg).toBeNull();
    expect(cell(135, '7d').avg).toBeCloseTo(0.00002, 12);
    expect(cell(575, '30d').avg).toBeNull();
    expect(cell(576, '30d').avg).toBeCloseTo(0.00002, 12);
  });

  it('keeps a listed market the table has no row for, with null figures and no coverage, and sorts by open interest', async () => {
    const snapshot = await handSnapshot([market('SMALL', { oi: 10_000 }), market('BIG', { oi: 9_000_000 }), market('NEW', { oi: 500_000 })]);
    const averages = fundingAverages(snapshot.perps, rows([fullyCovered('BIG', 'paid'), fullyCovered('GONE', 'paid')]));
    expect(averages.rows.map((row) => row.id)).toEqual(['BIG', 'NEW', 'SMALL']);
    expect(averages.rows[1]['24h']).toEqual({ avg: null, avgYr: null, coverage: 0, hours: 0, basis: null });
    // A market the table holds and the list does not (delisted) is not a row.
    expect(averages.rows.find((row) => row.id === 'GONE')).toBeUndefined();
    expect(averages.windows['24h']).toEqual({ hours: 24, qualified: 1, basis: 'paid' });
  });

  it('is exactly zero, not null, for a market whose paid rate was 0 every hour', async () => {
    const snapshot = await handSnapshot([market('AAA')]);
    const cell = fundingAverages(snapshot.perps, rows([fullyCovered('AAA', 'paid', { rate: 0 })])).rows[0]['24h'];
    expect(cell.avg).toBe(0);
    expect(cell.avgYr).toBe(0);
  });
});

describe('the sign flips', () => {
  const two = async () => handSnapshot([market('UP', { oi: 3_000_000 }), market('DOWN', { oi: 2_000_000 }), market('STEADY', { oi: 9_000_000 }), market('ZERO', { oi: 1_000_000 })]);

  it('lists the markets whose first and last hour have opposite signs, with the direction', async () => {
    const snapshot = await two();
    const flips = fundingFlips(
      snapshot.perps,
      digestOf([
        fullyCovered('UP', 'paid', { first: -0.00001, last: 0.00002 }),
        fullyCovered('DOWN', 'sampled', { first: 0.00003, last: -0.00001 }),
        fullyCovered('STEADY', 'paid', { first: 0.00001, last: 0.00004 }),
        fullyCovered('ZERO', 'paid', { first: 0, last: -0.00001 }),
      ])
    );
    const day = flips.windows['24h'];
    expect(day).toMatchObject({ hours: 24, qualified: 4, count: 2, basis: 'mixed' });
    expect(day.rows.map((row) => [row.id, row.direction, row.basis, row.coverage])).toEqual([
      ['UP', 'toLongsPay', 'paid', 1],
      ['DOWN', 'toShortsPay', 'sampled', 1],
    ]);
    expect(day.rows[0]).toMatchObject({ from: -0.00001, to: 0.00002, name: 'UP', dex: null, oiUsd: 3_000_000 });
    expect(flips.windows['7d'].count).toBe(2);
  });

  it('does not judge a market the table covers under 80 % in the window, and does not count it as evaluated', async () => {
    const snapshot = await two();
    const flips = fundingFlips(
      snapshot.perps,
      digestOf([
        { ...fullyCovered('UP', 'paid', { first: -0.00001, last: 0.00002 }), '24h': windowDigest(19, { first: -0.00001, last: 0.00002 }) },
        fullyCovered('DOWN', 'paid', { first: 0.00003, last: -0.00001 }),
      ])
    );
    expect(flips.windows['24h']).toMatchObject({ qualified: 1, count: 1 });
    expect(flips.windows['24h'].rows.map((row) => row.id)).toEqual(['DOWN']);
    expect(flips.windows['7d'].count).toBe(2);
  });

  it('keeps the largest open interest first and cuts the list at 50, the count keeping the total', async () => {
    const many = Array.from({ length: 60 }, (_, i) => market(`M${String(i).padStart(2, '0')}`, { oi: 100_000 + i * 1_000 }));
    const snapshot = await handSnapshot(many);
    const flips = fundingFlips(snapshot.perps, digestOf(many.map((m) => fullyCovered(m.c, 'paid', { first: -0.00001, last: 0.00001 }))));
    const day = flips.windows['24h'];
    expect(day.count).toBe(60);
    expect(day.rows).toHaveLength(FUNDING_FLIPS_LIST_SIZE);
    expect(day.rows[0].id).toBe('M59');
    expect(day.rows[49].id).toBe('M10');
  });

  it('has no flip and no basis when no market is evaluated', async () => {
    const snapshot = await two();
    const flips = fundingFlips(snapshot.perps, digestOf([{ market: 'UP', '24h': windowDigest(3), '7d': windowDigest(3), '30d': windowDigest(3) }]));
    expect(flips.windows['24h']).toEqual({ hours: 24, qualified: 0, basis: null, count: 0, rows: [] });
  });
});

describe('the answer and the state of each block', () => {
  const parse = (funding: ReturnType<typeof buildFunding>) => {
    const result = perpsFundingSchema.safeParse(JSON.parse(JSON.stringify(funding)));
    expect(result.success ? null : result.error.issues.slice(0, 3)).toBeNull();
  };
  const FULL_DIGEST = (snapshot: Awaited<ReturnType<typeof fullSnapshot>>, basis: 'paid' | 'sampled' | 'mixed' = 'paid'): FundingDigest =>
    digestOf(snapshot.perps.rows.filter((row) => row.fundingRate !== null).map((row) => fullyCovered(row.id, basis, { rate: row.fundingRate as number })), FUNDING_AT - 20_000);

  it('is ok everywhere with a snapshot and a table that has paid rates for every hour', async () => {
    const snapshot = await fullSnapshot();
    const funding = buildFunding(snapshot, FULL_DIGEST(snapshot), FUNDING_AT);
    parse(funding);
    expect(funding.seq).toBe(snapshot.seq);
    for (const key of ['headline', 'lists', 'paid', 'pairs', 'cuts', 'flips', 'averages'] as const) {
      expect([key, funding[key].status]).toEqual([key, 'ok']);
    }
    expect(funding.averages.readAt).toBe(FUNDING_AT - 20_000);
    expect([...funding.averages.source].sort()).toEqual(['hyperliquid', 'liquidterminal']);
    expect(funding.headline.readAt).toBe(snapshot.readAt);
    expect(funding.averages.data!.rows).toHaveLength(354);
  });

  it('answers the live blocks and says the history is warming when the table is empty, never a zero', async () => {
    const snapshot = await fullSnapshot();
    const funding = buildFunding(snapshot, digestOf([]), FUNDING_AT);
    parse(funding);
    expect(funding.headline.status).toBe('ok');
    expect(funding.pairs.status).toBe('ok');
    for (const block of [funding.flips, funding.averages]) {
      expect(block).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
    }
  });

  it('says the history has no copy while the scheduler has not computed it', async () => {
    const snapshot = await fullSnapshot();
    const funding = buildFunding(snapshot, null, FUNDING_AT);
    parse(funding);
    expect(funding.averages).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_NO_COPY] });
    expect(funding.headline.status).toBe('ok');
  });

  it('is partial, with the figures that can be backed, while only the sampled rate is stored (no paid rate yet)', async () => {
    const snapshot = await fullSnapshot();
    const funding = buildFunding(snapshot, FULL_DIGEST(snapshot, 'sampled'), FUNDING_AT);
    parse(funding);
    expect(funding.averages).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.FUNDING_PAID_NOT_STORED] });
    expect(funding.averages.data!.windows['30d'].basis).toBe('sampled');
    expect(funding.flips.reasons).toEqual([PERPS_REASON.FUNDING_PAID_NOT_STORED]);
  });

  it('is partial with FUNDING_HISTORY_WARMING, and null averages, when the table has only a few hours', async () => {
    const snapshot = await fullSnapshot();
    const few = digestOf(snapshot.perps.rows.map((row) => ({ market: row.id, '24h': windowDigest(6), '7d': windowDigest(6), '30d': windowDigest(6) })));
    const funding = buildFunding(snapshot, few, FUNDING_AT);
    parse(funding);
    expect(funding.averages.status).toBe('partial');
    expect(funding.averages.reasons).toEqual(expect.arrayContaining([PERPS_REASON.FUNDING_HISTORY_WARMING]));
    const data = funding.averages.data!;
    expect(data.rows.every((row) => row['24h'].avg === null && row['7d'].avg === null && row['30d'].avg === null)).toBe(true);
    expect(data.rows[0]['24h']).toMatchObject({ coverage: 0.25, hours: 6, basis: 'sampled' });
    expect(data.windows['24h']).toEqual({ hours: 24, qualified: 0, basis: null });
    expect(funding.flips.data!.windows['24h']).toMatchObject({ qualified: 0, count: 0 });
  });

  it('is partial with a 30 day window not covered yet while 24 h and 7 d are', async () => {
    const snapshot = await fullSnapshot();
    const partial = digestOf(
      snapshot.perps.rows.map((row) => ({ market: row.id, '24h': windowDigest(24, { paidHours: 24 }), '7d': windowDigest(168, { paidHours: 168 }), '30d': windowDigest(300, { paidHours: 300 }) }))
    );
    const funding = buildFunding(snapshot, partial, FUNDING_AT);
    expect(funding.averages).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
    expect(funding.averages.data!.windows).toMatchObject({ '24h': { qualified: 354 }, '7d': { qualified: 354 }, '30d': { qualified: 0 } });
    // The flips only report 24 h and 7 d, which are covered: that block is whole.
    expect(funding.flips.status).toBe('ok');
  });

  it('says a history older than two of its periods is stale and keeps the figures', async () => {
    const snapshot = await fullSnapshot();
    const old = FULL_DIGEST(snapshot);
    const funding = buildFunding(snapshot, { ...old, readAtMs: FUNDING_AT - 11 * 60_000 }, FUNDING_AT);
    expect(funding.averages).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.FUNDING_HISTORY_STALE] });
    expect(funding.averages.data).not.toBeNull();
    expect(funding.headline.status).toBe('ok');
    expect(buildFunding(snapshot, { ...old, readAtMs: FUNDING_AT - 9 * 60_000 }, FUNDING_AT).averages.status).toBe('ok');
  });

  it('says what is missing when the HIP-3 copy is: the live blocks cover the natives, the pairs are empty and partial', async () => {
    const snapshot = await fullSnapshot({ hip3: false });
    const funding = buildFunding(snapshot, FULL_DIGEST(snapshot), FUNDING_AT);
    parse(funding);
    expect(funding.headline).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.HIP3_NO_COPY] });
    expect(funding.headline.data!.hip3).toBeNull();
    expect(funding.pairs).toMatchObject({ status: 'partial' });
    expect(funding.pairs.data!.rows).toEqual([]);
    expect(funding.averages.status).toBe('partial');
    expect(funding.averages.data!.rows).toHaveLength(179);
  });

  it('is partial without the categories copy and cuts by DEX only', async () => {
    const snapshot = await fullSnapshot({ categories: false });
    const funding = buildFunding(snapshot, null, FUNDING_AT);
    parse(funding);
    expect(funding.cuts).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.CATEGORIES_NO_COPY] });
    expect(funding.cuts.data!.byCategory).toBeNull();
    expect(funding.cuts.data!.byDex.length).toBeGreaterThan(1);
  });

  it('has no data in any block without a snapshot', () => {
    const funding = buildFunding(null, digestOf([fullyCovered('BTC', 'paid')]), FUNDING_AT);
    parse(funding);
    expect(funding.seq).toBeNull();
    expect(funding.updatedAt).toBe(FUNDING_AT);
    for (const key of ['headline', 'lists', 'paid', 'pairs', 'cuts', 'flips', 'averages'] as const) {
      expect([key, funding[key].status, funding[key].data]).toEqual([key, 'unavailable', null]);
    }
  });

  it('survives a market whose rate is null (a halted listing) in every block', async () => {
    const snapshot = await handSnapshot([market('AAA'), market('xyz:BBB', { f: null as unknown as number }), market('xyz:AAA', { f: -0.00001 })]);
    const funding = buildFunding(snapshot, digestOf([fullyCovered('AAA', 'paid'), fullyCovered('xyz:BBB', 'paid')]), FUNDING_AT);
    parse(funding);
    expect(funding.paid.data!.markets).toBe(2);
    expect(funding.headline.data).toMatchObject({ withRate: 2, skipped: 1 });
    expect(funding.lists.data!.eligible).toBe(2);
    expect(funding.averages.data!.rows).toHaveLength(3);
    expect(JSON.stringify(funding)).not.toContain('NaN');
  });

  it('keeps the hour of the next payment a whole hour after the moment of the answer', async () => {
    const snapshot = await fullSnapshot();
    const at = Date.UTC(2026, 11, 8, 11, 59, 59, 999);
    expect(buildFunding(snapshot, null, at).headline.data!.nextPaymentAt).toBe(Date.UTC(2026, 11, 8, 12));
    expect(buildFunding(snapshot, null, at + 1).headline.data!.nextPaymentAt).toBe(Date.UTC(2026, 11, 8, 13));
  });
});
