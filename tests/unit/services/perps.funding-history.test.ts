/**
 * The heat grid and the series of the Funding tab, without any I/O: order, one shared axis, nulls that are
 * never zeros, the basis of each market and of the whole grid, coverage, a market listed in the middle of the
 * window, gaps, windows, an empty or a young table, and what the block statuses say. The table is synthetic.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import { FUNDING_HEAT_ACTIVE_S, FUNDING_HEAT_MARKETS, FUNDING_HISTORY_DAYS, FUNDING_SERIES_TTL_S } from '../../../src/constants/perps.funding-history';
import { fundingHeatViewSchema, fundingSeriesCopySchema, perpsFundingHeatSchema, perpsFundingHistorySchema } from '../../../src/contracts/perps/funding-history';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildFundingHistory, buildFundingSeries, buildHeat, buildHeatView, heatMarkets, hoursOf } from '../../../src/services/perps/perps.funding-history';
import { windowStart } from '../../../src/services/perps/perps.market-hourly';
import {
  FUNDING_AT,
  HOUR_MS,
  LAST_CLOSED,
  TO_HOUR,
  fullSnapshot,
  gridRowsOf,
  handSnapshot,
  market,
  marketHoursOfFunding,
  syntheticFundingTable,
  type FundingTable,
} from '../../fixtures/perps/funding-history-inputs';

const FOURTEEN = hoursOf(14);

/** A grid view of `ids` made from a table, as the scheduler computes it. */
function viewOf(table: FundingTable, ids: string[], readAt = FUNDING_AT - 60_000) {
  const from = windowStart(LAST_CLOSED, FOURTEEN);
  const refs = ids.map((id) => ({ id, name: id.replace(/^.*:/, ''), dex: id.includes(':') ? id.slice(0, id.indexOf(':')) : null, oiUsd: 1_000_000 }));
  return buildHeatView(refs, gridRowsOf(table, ids, from, LAST_CLOSED), LAST_CLOSED, FOURTEEN, readAt);
}

const ids = ['BTC', 'ETH', 'xyz:SOXL'];

describe('heatMarkets', () => {
  it('takes the 60 largest markets by open interest, then by id, with the DEX of a HIP-3 market and none for a native one', async () => {
    const snapshot = await fullSnapshot();
    const picked = heatMarkets(snapshot.perps);
    expect(picked).toHaveLength(FUNDING_HEAT_MARKETS);
    const oi = picked.map((m) => m.oiUsd ?? -1);
    expect([...oi].sort((a, b) => b - a)).toEqual(oi);
    expect(picked.find((m) => m.id.includes(':'))?.dex).not.toBeNull();
    expect(picked.find((m) => !m.id.includes(':'))?.dex).toBeNull();
  });

  it('takes every market when there are fewer than 60', async () => {
    const snapshot = await handSnapshot([market('BTC', { oi: 5_000_000 }), market('ETH', { oi: 7_000_000 }), market('xyz:A', { oi: 7_000_000 })]);
    expect(heatMarkets(snapshot.perps).map((m) => m.id)).toEqual(['ETH', 'xyz:A', 'BTC']);
  });
});

describe('buildHeatView', () => {
  it('lays each market out on one axis of 336 hours ending with the latest closed hour, a paid flag per hour, null where there is no rate', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: LAST_CLOSED - 100 * HOUR_MS });
    const view = viewOf(table, ids);
    expect(fundingHeatViewSchema.parse(view)).toEqual(view);
    expect(view.hours).toBe(FOURTEEN);
    expect(view.toHourMs).toBe(LAST_CLOSED);
    for (const m of view.markets) {
      expect(m.rates).toHaveLength(FOURTEEN);
      expect(m.paid).toHaveLength(FOURTEEN);
      expect(m.paid).toMatch(/^[01]+$/);
    }
    // The last 100 hours are sampled, the earlier ones paid.
    const btc = view.markets[0];
    expect(btc.paid.slice(-90)).toBe('0'.repeat(90));
    expect(btc.paid.slice(0, 200)).toContain('1');
    // A missing hour is null, never 0.
    expect(btc.rates.some((rate) => rate === null)).toBe(true);
    expect(btc.rates.every((rate, slot) => (rate === null ? btc.paid[slot] === '0' : true))).toBe(true);
  });

  it('ignores a row outside the window, off the hour or of a market that is not on the grid', () => {
    const from = windowStart(LAST_CLOSED, FOURTEEN);
    const view = buildHeatView(
      [{ id: 'BTC', name: 'BTC', dex: null, oiUsd: 1 }],
      [
        { market: 'BTC', hourMs: from - HOUR_MS, rate: 1, paid: true },
        { market: 'BTC', hourMs: LAST_CLOSED + HOUR_MS, rate: 2, paid: true },
        { market: 'BTC', hourMs: from + 30 * 60_000, rate: 3, paid: true },
        { market: 'ETH', hourMs: from, rate: 4, paid: true },
        { market: 'BTC', hourMs: from, rate: 0, paid: true },
      ],
      LAST_CLOSED,
      FOURTEEN,
      FUNDING_AT
    );
    expect(view.markets).toHaveLength(1);
    expect(view.markets[0].rates.filter((rate) => rate !== null)).toEqual([0]);
    expect(view.markets[0].rates[0]).toBe(0);
  });
});

/** The snapshot the synthetic table is made for: three markets with a rate, one of them HIP-3. */
function snapshotless() {
  return {
    perps: { rows: ids.map((id, index) => ({ id, fundingRate: 0.00001 * (index + 1) })) },
  } as unknown as Parameters<typeof syntheticFundingTable>[0];
}

describe('buildHeat', () => {
  const NOW = FUNDING_AT;

  it('is the contract, with the 14 day window on one shared axis, the order of the grid, and a basis for each market and for the whole', () => {
    const paidUntilEnd = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: LAST_CLOSED });
    const answer = buildHeat(viewOf(paidUntilEnd, ids), 14, NOW);
    expect(perpsFundingHeatSchema.parse(JSON.parse(JSON.stringify(answer)))).toEqual(answer);
    expect(answer).toMatchObject({ days: 14, updatedAt: FUNDING_AT - 60_000 });
    const grid = answer.grid.data!;
    expect(grid.times).toHaveLength(FOURTEEN);
    expect(grid.times[0]).toBe(LAST_CLOSED - (FOURTEEN - 1) * HOUR_MS);
    expect(grid.times[FOURTEEN - 1]).toBe(LAST_CLOSED);
    grid.times.slice(1).forEach((time, index) => expect(time - grid.times[index]).toBe(HOUR_MS));
    expect(grid.markets.map((m) => m.id)).toEqual(ids);
    for (const m of grid.markets) {
      expect(m.rates).toHaveLength(FOURTEEN);
      expect(m.paid).toHaveLength(FOURTEEN);
      expect(m.basis).toBe('paid');
      expect(m.hours).toBe(m.rates.filter((rate) => rate !== null).length);
      expect(m.paidHours).toBe(m.hours);
      expect(m.coverage).toBeCloseTo(m.hours / FOURTEEN, 10);
    }
    expect(grid.basis).toBe('paid');
    expect(answer.grid).toMatchObject({ status: 'ok', reasons: [], readAt: FUNDING_AT - 60_000, source: ['liquidterminal'] });
    expect(grid.coverage).toMatchObject({ hours: FOURTEEN, firstHourMs: grid.times[0], lastHourMs: LAST_CLOSED });
  });

  it('answers the 7 day window as the end of the 14 day one, with its own counts', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: LAST_CLOSED - 30 * HOUR_MS });
    const view = viewOf(table, ids);
    const two = buildHeat(view, 14, NOW).grid.data!;
    const one = buildHeat(view, 7, NOW).grid.data!;
    expect(one.times).toEqual(two.times.slice(-168));
    one.markets.forEach((m, index) => {
      expect(m.rates).toEqual(two.markets[index].rates.slice(-168));
      expect(m.paid).toBe(two.markets[index].paid.slice(-168));
      expect(m.hours).toBe(m.rates.filter((rate) => rate !== null).length);
      expect(m.paidHours).toBe([...m.paid].filter((flag) => flag === '1').length);
      expect(m.coverage).toBeCloseTo(m.hours / 168, 10);
    });
    // 30 hours of sampled rates close the window: a 7 day basis is mixed, and so is the grid's.
    expect(one.markets.map((m) => m.basis)).toEqual(['mixed', 'mixed', 'mixed']);
    expect(one.basis).toBe('mixed');
  });

  it('says a market paid in part is mixed, one with no paid hour is sampled, and the grid is mixed when its markets differ', () => {
    const paid = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: LAST_CLOSED });
    const sampled = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: 0 });
    const table: FundingTable = new Map([['BTC', paid.get('BTC')!], ['ETH', sampled.get('ETH')!], ['xyz:SOXL', paid.get('xyz:SOXL')!.map((h, k, all) => (k >= all.length - 100 ? { ...h, paid: null, sampled: 0.00001 } : h))]]);
    const grid = buildHeat(viewOf(table, ids), 14, NOW).grid.data!;
    expect(grid.markets.map((m) => m.basis)).toEqual(['paid', 'sampled', 'mixed']);
    expect(grid.basis).toBe('mixed');
  });

  it('shows a market listed in the middle of the window as null before its first hour, with the coverage it has', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: LAST_CLOSED });
    const listedAt = LAST_CLOSED - 100 * HOUR_MS;
    table.set('xyz:SOXL', table.get('xyz:SOXL')!.filter((h) => h.hourMs >= listedAt));
    const answer = buildHeat(viewOf(table, ids), 14, NOW);
    const soxl = answer.grid.data!.markets[2];
    expect(soxl.rates.slice(0, FOURTEEN - 101).every((rate) => rate === null)).toBe(true);
    expect(soxl.paid.slice(0, FOURTEEN - 101)).toBe('0'.repeat(FOURTEEN - 101));
    expect(soxl.coverage).toBeLessThan(0.31);
    expect(soxl.coverage).toBeGreaterThan(0.25);
    // The grid has hours from the other markets: it is whole.
    expect(answer.grid.status).toBe('ok');
    expect(answer.grid.data!.coverage.firstHourMs).toBe(answer.grid.data!.times[0]);
  });

  it('is partial, with the reason, when no cell of the grid is a paid rate (sampled rates only)', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: 0 });
    const answer = buildHeat(viewOf(table, ids), 14, NOW);
    expect(answer.grid).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.FUNDING_PAID_NOT_STORED] });
    expect(answer.grid.data!.basis).toBe('sampled');
    expect(answer.grid.data!.markets.every((m) => m.basis === 'sampled' && m.paidHours === 0)).toBe(true);
  });

  it('turns ok again as soon as one cell is a paid rate (the rule of the first half)', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: 0 });
    const btc = table.get('BTC')!;
    btc[btc.length - 2] = { ...btc[btc.length - 2], paid: 0.00002 };
    const answer = buildHeat(viewOf(table, ids), 14, NOW);
    expect(answer.grid.status).toBe('ok');
    expect(answer.grid.data!.markets[0].basis).toBe('mixed');
  });

  it('is partial and warming when the table starts after the window does', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 8, paidUntil: LAST_CLOSED });
    const answer = buildHeat(viewOf(table, ids), 14, NOW);
    expect(answer.grid.status).toBe('partial');
    expect(answer.grid.reasons).toEqual([PERPS_REASON.FUNDING_HISTORY_WARMING]);
    const grid = answer.grid.data!;
    expect(grid.coverage.firstHourMs).toBeGreaterThan(grid.times[0]);
    expect(grid.markets[0].rates.slice(0, 100).every((rate) => rate === null)).toBe(true);
    // The 7 day window of the same table is whole.
    expect(buildHeat(viewOf(table, ids), 7, NOW).grid.status).toBe('ok');
  });

  it('is unavailable, with no data and no zero, for an empty table', () => {
    const empty = viewOf(new Map(), ids);
    const answer = buildHeat(empty, 14, NOW);
    expect(perpsFundingHeatSchema.parse(answer)).toEqual(answer);
    expect(answer.grid).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING], readAt: null });
    expect(JSON.stringify(answer)).not.toContain('"rates"');
  });

  it('is unavailable with no copy at all, and takes the clock of the request for its date', () => {
    const answer = buildHeat(null, 7, NOW);
    expect(answer).toMatchObject({ updatedAt: NOW, days: 7, grid: { status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HEAT_NO_COPY] } });
  });

  it('is stale, and says so, once the copy is older than two periods', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: LAST_CLOSED });
    const view = viewOf(table, ids, NOW - 2 * FUNDING_HEAT_ACTIVE_S * 1000 - 1);
    expect(buildHeat(view, 14, NOW).grid).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.FUNDING_HEAT_STALE] });
    expect(buildHeat(viewOf(table, ids, NOW - 2 * FUNDING_HEAT_ACTIVE_S * 1000), 14, NOW).grid.status).toBe('ok');
  });

  it('keeps a market with no rate on the grid as a row of nulls with a null basis', () => {
    const table = syntheticFundingTable(snapshotless(), { days: 20, paidUntil: LAST_CLOSED });
    table.delete('ETH');
    const eth = buildHeat(viewOf(table, ids), 14, NOW).grid.data!.markets[1];
    expect(eth).toMatchObject({ id: 'ETH', basis: null, hours: 0, paidHours: 0, coverage: 0 });
    expect(eth.rates.every((rate) => rate === null)).toBe(true);
  });

  it('keeps a rate of exactly 0 as a rate', () => {
    const view = buildHeatView([{ id: 'BTC', name: 'BTC', dex: null, oiUsd: 1 }], [{ market: 'BTC', hourMs: LAST_CLOSED, rate: 0, paid: true }], LAST_CLOSED, FOURTEEN, FUNDING_AT);
    const btc = buildHeat(view, 14, NOW).grid.data!.markets[0];
    expect(btc.rates.at(-1)).toBe(0);
    expect(btc.hours).toBe(1);
  });
});

describe('buildFundingSeries', () => {
  const snapshot = snapshotless();

  it.each(FUNDING_HISTORY_DAYS)('lays out %s days of one market: one entry per hour, ending with the latest closed hour', (days) => {
    const table = syntheticFundingTable(snapshot, { days: 100, paidUntil: LAST_CLOSED });
    const hours = hoursOf(days);
    const series = buildFundingSeries(marketHoursOfFunding(table, 'BTC', windowStart(LAST_CLOSED, hours), LAST_CLOSED), LAST_CLOSED, days);
    expect(series.times).toHaveLength(hours);
    expect(series.rates).toHaveLength(hours);
    expect(series.paid).toHaveLength(hours);
    expect(series.times[hours - 1]).toBe(LAST_CLOSED);
    expect(series.times[0]).toBe(windowStart(LAST_CLOSED, hours));
    expect(series.coverage).toMatchObject({ hours, lastHourMs: expect.any(Number) });
    expect(series.coverage.present + series.coverage.missingHours).toBeLessThanOrEqual(hours);
    expect(series.basis).toBe('paid');
    expect(series.paidHours).toBe(series.coverage.present);
  });

  it('excludes the hour in progress, which the live route serves', () => {
    const table = syntheticFundingTable(snapshot, { days: 10, paidUntil: LAST_CLOSED });
    const series = buildFundingSeries(marketHoursOfFunding(table, 'BTC', 0, TO_HOUR), LAST_CLOSED, 7);
    expect(series.times).not.toContain(TO_HOUR);
    expect(series.coverage.lastHourMs).toBeLessThanOrEqual(LAST_CLOSED);
  });

  it('lists the missing hours after the first one as gaps, and the hours before it as nothing', () => {
    const base = syntheticFundingTable(snapshot, { days: 10, paidUntil: LAST_CLOSED });
    const keep = new Set<number>();
    const first = windowStart(LAST_CLOSED, 168) + 20 * HOUR_MS;
    const rows = marketHoursOfFunding(base, 'BTC', first, LAST_CLOSED).filter((row) => ![first + 5 * HOUR_MS, first + 6 * HOUR_MS, first + 40 * HOUR_MS].includes(row.hourMs));
    rows.forEach((row) => keep.add(row.hourMs));
    const series = buildFundingSeries(rows, LAST_CLOSED, 7);
    expect(series.coverage.firstHourMs).toBe(rows[0].hourMs);
    expect(series.rates.slice(0, 20).every((rate) => rate === null)).toBe(true);
    // The hours before the first one are not gaps; the runs after it are.
    expect(series.gaps.every((gap) => gap.fromMs >= (series.coverage.firstHourMs ?? 0))).toBe(true);
    expect(series.gaps).toContainEqual({ fromMs: first + 5 * HOUR_MS, toMs: first + 6 * HOUR_MS });
    expect(series.gaps).toContainEqual({ fromMs: first + 40 * HOUR_MS, toMs: first + 40 * HOUR_MS });
    expect(series.coverage.missingHours).toBe(series.gaps.reduce((sum, gap) => sum + (gap.toMs - gap.fromMs) / HOUR_MS + 1, 0));
  });

  it('prefers the paid rate, falls back to the sampled one, and leaves an hour with neither null, never 0', () => {
    const hour = LAST_CLOSED - 2 * HOUR_MS;
    const row = (hourMs: number, sampled: number | null, paid: number | null) => ({ hourMs, markPx: null, oiUnits: null, oiUsd: null, volume24hUsd: null, fundingSampled: sampled, fundingPaid: paid, sampledAt: hourMs, source: 'snapshot' });
    const series = buildFundingSeries([row(hour, 0.1, 0.2), row(hour + HOUR_MS, 0.3, null), row(hour + 2 * HOUR_MS, null, null), row(hour - HOUR_MS, null, 0)], LAST_CLOSED, 7);
    const slot = (h: number): number => (h - series.times[0]) / HOUR_MS;
    expect(series.rates[slot(hour)]).toBe(0.2);
    expect(series.rates[slot(hour + HOUR_MS)]).toBe(0.3);
    expect(series.rates[slot(hour + 2 * HOUR_MS)]).toBeNull();
    // A paid rate of 0 is a rate.
    expect(series.rates[slot(hour - HOUR_MS)]).toBe(0);
    expect(series.paid[slot(hour)]).toBe('1');
    expect(series.paid[slot(hour + HOUR_MS)]).toBe('0');
    expect(series.paid[slot(hour - HOUR_MS)]).toBe('1');
    expect(series.paidHours).toBe(2);
    expect(series.basis).toBe('mixed');
  });
});

describe('buildFundingHistory', () => {
  const snapshot = snapshotless();
  const copyOf = (table: FundingTable, days: 7 | 14 | 30 | 90 = 7, computedAt = FUNDING_AT) => {
    const hours = hoursOf(days);
    return fundingSeriesCopySchema.parse({
      computedAt,
      toHourMs: LAST_CLOSED,
      series: buildFundingSeries(marketHoursOfFunding(table, 'BTC', windowStart(LAST_CLOSED, hours), LAST_CLOSED), LAST_CLOSED, days),
    });
  };

  it('is the contract, ok when every hour is there and paid', () => {
    const table = syntheticFundingTable(snapshot, { days: 10, paidUntil: LAST_CLOSED });
    const answer = buildFundingHistory(copyOf(table), 'BTC', 7, FUNDING_AT);
    expect(perpsFundingHistorySchema.parse(JSON.parse(JSON.stringify(answer)))).toEqual(answer);
    expect(answer).toMatchObject({ updatedAt: FUNDING_AT, market: 'BTC', days: 7 });
    // The synthetic table misses about 3 % of its hours: its gaps make the series partial, with the reason.
    expect(answer.series.reasons).toContain(PERPS_REASON.FUNDING_SERIES_GAPS);
  });

  it('is ok with no missing hour, a paid rate everywhere', () => {
    const rows = Array.from({ length: 168 }, (_, k) => ({ hourMs: windowStart(LAST_CLOSED, 168) + k * HOUR_MS, markPx: null, oiUnits: null, oiUsd: null, volume24hUsd: null, fundingSampled: null, fundingPaid: 0.00001, sampledAt: 1, source: 'hd_paid' }));
    const answer = buildFundingHistory({ computedAt: FUNDING_AT, toHourMs: LAST_CLOSED, series: buildFundingSeries(rows, LAST_CLOSED, 7) }, 'BTC', 7, FUNDING_AT);
    expect(answer.series).toMatchObject({ status: 'ok', reasons: [] });
    expect(answer.series.data).toMatchObject({ basis: 'paid', paidHours: 168, gaps: [], coverage: { present: 168, missingHours: 0 } });
  });

  it('is partial and says no paid rate is stored when every hour is a sampled rate', () => {
    const table = syntheticFundingTable(snapshot, { days: 10, paidUntil: 0 });
    const answer = buildFundingHistory(copyOf(table), 'BTC', 7, FUNDING_AT);
    expect(answer.series.status).toBe('partial');
    expect(answer.series.reasons).toContain(PERPS_REASON.FUNDING_PAID_NOT_STORED);
    expect(answer.series.data!.basis).toBe('sampled');
  });

  it('is partial and warming when the table starts after the window', () => {
    const table = syntheticFundingTable(snapshot, { days: 10, paidUntil: LAST_CLOSED });
    const answer = buildFundingHistory(copyOf(table, 30), 'BTC', 30, FUNDING_AT);
    expect(answer.series.status).toBe('partial');
    expect(answer.series.reasons).toContain(PERPS_REASON.FUNDING_HISTORY_WARMING);
    expect(answer.series.data!.coverage.firstHourMs).toBeGreaterThan(answer.series.data!.times[0]);
    expect(answer.series.data!.rates.slice(0, 400).every((rate) => rate === null)).toBe(true);
  });

  it('is unavailable, with no data, for a market with no rate in the window', () => {
    const answer = buildFundingHistory(copyOf(new Map()), 'BTC', 7, FUNDING_AT);
    expect(answer.series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
    expect(perpsFundingHistorySchema.parse(answer)).toEqual(answer);
  });

  it.each(FUNDING_HISTORY_DAYS)('is stale after two TTLs of the %s day window', (days) => {
    const hours = hoursOf(days);
    const rows = Array.from({ length: hours }, (_, k) => ({ hourMs: windowStart(LAST_CLOSED, hours) + k * HOUR_MS, markPx: null, oiUnits: null, oiUsd: null, volume24hUsd: null, fundingSampled: null, fundingPaid: 0.00001, sampledAt: 1, source: 'hd_paid' }));
    const copy = { computedAt: FUNDING_AT, toHourMs: LAST_CLOSED, series: buildFundingSeries(rows, LAST_CLOSED, days) };
    const ttlMs = FUNDING_SERIES_TTL_S[days] * 1000;
    expect(buildFundingHistory(copy, 'BTC', days, FUNDING_AT + 2 * ttlMs).series).toMatchObject({ status: 'ok', reasons: [] });
    const stale = buildFundingHistory(copy, 'BTC', days, FUNDING_AT + 2 * ttlMs + 1);
    expect(stale.series.status).toBe('stale');
    expect(stale.series.reasons).toContain(PERPS_REASON.FUNDING_SERIES_STALE);
  });
});
