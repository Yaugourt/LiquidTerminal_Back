/**
 * The price line of the market page, without I/O: the series of an hourly window from the rows of the table, its gaps
 * and coverage, and the block's status for a young table, an empty one, a series with holes and an old copy.
 */
import { PRICE_HISTORY_STALE_AFTER_TTLS, PRICE_HISTORY_TTL_S } from '../../../src/constants/perps.market';
import { markPriceSeriesSchema } from '../../../src/contracts/perps/market';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildPriceHistory, buildPriceSeries } from '../../../src/services/perps/perps.price-history';

const H = 3_600_000;
const LAST = Date.UTC(2026, 11, 9, 9, 0, 0);
const rows = (from: number, to: number, skip: number[] = []) => {
  const out = [];
  for (let hour = from; hour <= to; hour += H) if (!skip.includes(hour)) out.push({ hourMs: hour, markPx: 100 + (hour - from) / H });
  return out;
};

describe('buildPriceSeries', () => {
  it('gives one entry a hour, oldest first, ending with the last closed hour, and no gap for a full window', () => {
    const series = buildPriceSeries(rows(LAST - 23 * H, LAST), LAST, 24);
    expect(markPriceSeriesSchema.parse(series)).toEqual(series);
    expect(series.times).toHaveLength(24);
    expect(series.times[0]).toBe(LAST - 23 * H);
    expect(series.times[23]).toBe(LAST);
    expect(series.markPx[0]).toBe(100);
    expect(series.gaps).toEqual([]);
    expect(series.coverage).toEqual({ firstHourMs: LAST - 23 * H, lastHourMs: LAST, hours: 24, present: 24, missingHours: 0 });
  });

  it('leaves a missing hour null and names it as a gap, never fills it', () => {
    const series = buildPriceSeries(rows(LAST - 23 * H, LAST, [LAST - 5 * H, LAST - 4 * H]), LAST, 24);
    expect(series.markPx[18]).toBeNull();
    expect(series.markPx[19]).toBeNull();
    expect(series.gaps).toEqual([{ fromMs: LAST - 5 * H, toMs: LAST - 4 * H }]);
    expect(series.coverage).toMatchObject({ present: 22, missingHours: 2 });
  });

  it('does not count the hours before the table began as gaps, and ignores rows outside the window and prices that are not prices', () => {
    const input = [...rows(LAST - 9 * H, LAST), { hourMs: LAST + H, markPx: 5 }, { hourMs: LAST - 30 * H, markPx: 5 }, { hourMs: LAST - 12 * H, markPx: 0 }, { hourMs: LAST - 11 * H, markPx: null }, { hourMs: LAST - 10 * H, markPx: Number.NaN }];
    const series = buildPriceSeries(input, LAST, 24);
    expect(series.coverage).toMatchObject({ firstHourMs: LAST - 9 * H, present: 10, missingHours: 0 });
    expect(series.gaps).toEqual([]);
    expect(series.markPx.filter((px) => px !== null)).toHaveLength(10);
  });

  it('is an empty line with null coverage for a table with no row of the window', () => {
    const series = buildPriceSeries([], LAST, 24);
    expect(series.markPx.every((px) => px === null)).toBe(true);
    expect(series.coverage).toMatchObject({ firstHourMs: null, lastHourMs: null, present: 0 });
  });
});

describe('buildPriceHistory', () => {
  const copyOf = (series: ReturnType<typeof buildPriceSeries>, computedAt = LAST + 20 * 60_000) => ({ computedAt, toHourMs: LAST, series });

  it('is ok for a whole window and carries the market and the window', () => {
    const answer = buildPriceHistory(copyOf(buildPriceSeries(rows(LAST - 23 * H, LAST), LAST, 24)), 'xyz:SP500', 24, LAST + 21 * 60_000);
    expect(answer).toMatchObject({ market: 'xyz:SP500', hours: 24, updatedAt: LAST + 20 * 60_000, series: { status: 'ok', reasons: [], source: ['liquidterminal'] } });
  });

  it('is partial with a reason for a window that starts before the table, and for holes after its start', () => {
    const young = buildPriceHistory(copyOf(buildPriceSeries(rows(LAST - 9 * H, LAST), LAST, 24)), 'BTC', 24, LAST + 21 * 60_000);
    expect(young.series).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.PRICE_HISTORY_WARMING] });
    const holes = buildPriceHistory(copyOf(buildPriceSeries(rows(LAST - 23 * H, LAST, [LAST - 3 * H]), LAST, 24)), 'BTC', 24, LAST + 21 * 60_000);
    expect(holes.series).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.PRICE_HISTORY_GAPS] });
  });

  it('is unavailable, with no data and its reason, when no hour of the window has a price', () => {
    const answer = buildPriceHistory(copyOf(buildPriceSeries([], LAST, 24)), 'BTC', 24, LAST + 21 * 60_000);
    expect(answer.series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.PRICE_HISTORY_WARMING] });
  });

  it('is stale once the copy is older than two of its periods, with its own read time', () => {
    const copy = copyOf(buildPriceSeries(rows(LAST - 23 * H, LAST), LAST, 24), LAST + 20 * 60_000);
    const late = copy.computedAt + PRICE_HISTORY_STALE_AFTER_TTLS * PRICE_HISTORY_TTL_S[24] * 1000 + 1;
    expect(buildPriceHistory(copy, 'BTC', 24, late).series).toMatchObject({ status: 'stale', readAt: copy.computedAt, reasons: [PERPS_REASON.PRICE_HISTORY_STALE] });
    expect(buildPriceHistory(copy, 'BTC', 24, late - 2).series.status).toBe('ok');
  });
});
