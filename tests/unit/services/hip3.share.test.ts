/**
 * The pure rules of `GET /hip3/share`: what a day is, when it can be compared, and the categories. The rows are
 * SYNTHETIC with constant figures (tests/fixtures/hip3/share-inputs.ts), so the true share of every day is known and a
 * share that differs from it can only be a change of what the table covers.
 */
import { HIP3_SHARE_COVERAGE_DAYS, HIP3_SHARE_MIX_DAYS } from '../../../src/constants/hip3';
import { hip3ShareCopySchema, hip3ShareSchema, type Hip3ShareCopy, type Hip3ShareMeasure } from '../../../src/contracts/hip3/share';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildShareAnswer, buildShareCopy, shareWindow } from '../../../src/services/hip3/hip3.share';
import { DAY, MARKETS, NOW, TRUE_OI_SHARE, TRUE_VOLUME_SHARE, YESTERDAY, categoriesView, shareRows } from '../../fixtures/hip3/share-inputs';

const build = (rows: ReturnType<typeof shareRows>): Hip3ShareCopy => hip3ShareCopySchema.parse(buildShareCopy(rows, NOW, categoriesView()));
const shares = (measure: Hip3ShareMeasure): Array<number | null> => measure.hip3Usd.map((value, i) => (value === null ? null : value / (measure.totalUsd[i] as number)));
const only = (copy: Hip3ShareCopy) => {
  if (!copy.share || !copy.mix) throw new Error('no data');
  return { share: copy.share, mix: copy.mix };
};
const nullDays = (measure: Hip3ShareMeasure): number[] => measure.gap.flatMap((gap, i) => (gap === null ? [] : [i]));
const dropOn = (markets: string[], days: number[]) => (market: string, day: number) => markets.includes(market) && days.includes(day);
const XYZ = ['xyz:SPX', 'xyz:GOLD', 'xyz:DUST'];

describe('what a day is', () => {
  it('ends yesterday: the day in progress is never a point', () => {
    expect(shareWindow(NOW).toDay).toBe(YESTERDAY);
    expect(shareWindow(Date.UTC(2026, 11, 29, 0, 0, 0)).toDay).toBe(YESTERDAY);
    const { share } = only(build(shareRows(20)));
    expect(share.days).toHaveLength(20);
    expect(share.days.at(-1)).toBe('2026-12-28');
    expect(share.days[0]).toBe('2026-12-09');
  });

  it('gives the true share of each day, volume and open interest apart', () => {
    const { share } = only(build(shareRows(20)));
    for (const value of shares(share.volume)) expect(value).toBeCloseTo(TRUE_VOLUME_SHARE, 12);
    for (const value of shares(share.openInterest)) expect(value).toBeCloseTo(TRUE_OI_SHARE, 12);
    expect(share.markets.native).toEqual(share.days.map(() => 3));
    expect(share.markets.hip3).toEqual(share.days.map(() => 5));
  });

  it('keeps 90 days at most, and lists none before the first the sampler wrote', () => {
    expect(only(build(shareRows(130))).share.days).toHaveLength(90);
    expect(only(build(shareRows(4))).share.days).toHaveLength(4);
  });

  it('writes a day without a sampled row null and says so, never zero', () => {
    const { share, mix } = only(build(shareRows(10, (_market, day) => day === 4)));
    expect(share.days).toHaveLength(10);
    for (const measure of [share.volume, share.openInterest]) {
      expect(measure.gap[4]).toBe('not_sampled');
      expect([measure.hip3Usd[4], measure.totalUsd[4]]).toEqual([null, null]);
      expect(nullDays(measure)).toEqual([4]);
    }
    expect(share.markets.hip3[4]).toBeNull();
    expect(mix.categories.every((category) => category.volumeUsd[4] === null)).toBe(true);
  });

  it('does not count a day that has one side only: a native-only hour is not the market', () => {
    const hip3 = MARKETS.filter((market) => market.id.includes(':')).map((market) => market.id);
    const { share } = only(build(shareRows(10, dropOn(hip3, [6]))));
    expect(share.volume.gap[6]).toBe('not_sampled');
    expect(share.volume.hip3Usd[6]).toBeNull();
  });

  it('ignores a market with a row and no volume for the volume only', () => {
    const rows = shareRows(10);
    const spx = rows.find((row) => row.market === 'xyz:SPX') as (typeof rows)[number];
    spx.volumeUsd[5] = null;
    const { share } = only(build(rows));
    expect(share.volume.gap[5]).toBe('markets_missing');
    expect(share.openInterest.gap[5]).toBeNull();
  });
});

describe('a change of coverage is never a change of share', () => {
  it('nulls a day a whole DEX is missing from, and only that day', () => {
    const { share } = only(build(shareRows(20, dropOn(XYZ, [12]))));
    // Without the rule the day would read 98 / 1,098 = 8.9 % against 28.6 %.
    expect(share.volume.gap[12]).toBe('markets_missing');
    expect(share.openInterest.gap[12]).toBe('markets_missing');
    expect([share.volume.hip3Usd[12], share.volume.totalUsd[12]]).toEqual([null, null]);
    expect(nullDays(share.volume)).toEqual([12]);
    expect(share.markets.hip3[12]).toBe(2);
  });

  it('nulls every day of a hole shorter than the run that means a market stopped', () => {
    const hole = Array.from({ length: HIP3_SHARE_COVERAGE_DAYS - 1 }, (_, i) => 10 + i);
    const { share } = only(build(shareRows(25, dropOn(XYZ, hole))));
    expect(nullDays(share.volume)).toEqual(hole);
  });

  it('nulls a hole on the first days and on the last day, where one side of the record is short', () => {
    for (const days of [[0], [1], [0, 1], [1, 2, 3], [19], [18, 19]]) {
      const { share } = only(build(shareRows(20, dropOn(XYZ, days))));
      expect(nullDays(share.volume)).toEqual(days);
    }
  });

  it('nulls a missing large native market too', () => {
    const { share } = only(build(shareRows(15, dropOn(['BTC'], [7]))));
    expect(nullDays(share.volume)).toEqual([7]);
  });

  it('keeps a day whose missing markets weigh 2 % of their side or less, and the share moves by under half a point', () => {
    // DUST is 2 of 400 (0.5 %) of the HIP-3 volume.
    const { share } = only(build(shareRows(15, dropOn(['xyz:DUST'], [7]))));
    expect(nullDays(share.volume)).toEqual([]);
    expect(Math.abs((shares(share.volume)[7] as number) - TRUE_VOLUME_SHARE)).toBeLessThan(0.005);
  });

  it('shows a market that stopped trading for good once it has been away for a week: that fall is real', () => {
    const gone = (market: string, day: number) => XYZ.includes(market) && day >= 10;
    const { share } = only(build(shareRows(25, gone)));
    expect(nullDays(share.volume)).toEqual([]);
    expect(shares(share.volume)[10]).toBeCloseTo(98 / 1_098, 12);
    expect(shares(share.volume)[9]).toBeCloseTo(TRUE_VOLUME_SHARE, 12);
  });

  it('keeps a halt younger than a week unconfirmed: null, not a fall', () => {
    const { share } = only(build(shareRows(20, (market, day) => XYZ.includes(market) && day >= 17)));
    expect(nullDays(share.volume)).toEqual([17, 18, 19]);
  });

  it('does not take a listing for a hole', () => {
    const { share } = only(build(shareRows(20, (market, day) => market === 'xyz:SPX' && day < 12)));
    expect(nullDays(share.volume)).toEqual([]);
  });

  it('holds for random holes: every day that is kept is within half a point of the true share', () => {
    // A seeded generator: the same 400 tables on every run.
    let seed = 20261229;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    let kept = 0;
    let nulled = 0;
    for (let table = 0; table < 400; table++) {
      const days = 8 + Math.floor(random() * 40);
      // Holes of 1 to 6 days, each market on its own and a whole DEX at once, as close as one day apart.
      const holes = new Set<string>();
      const punch = (markets: string[], chance: number): void => {
        for (let from = Math.floor(random() * 4); from < days; ) {
          const length = 1 + Math.floor(random() * (HIP3_SHARE_COVERAGE_DAYS - 1));
          if (random() < chance) for (const market of markets) for (let day = from; day < from + length; day++) holes.add(`${market}|${day}`);
          from += length + 1 + Math.floor(random() * 12);
        }
      };
      punch(XYZ, 0.5);
      for (const market of MARKETS) punch([market.id], 0.15);
      // Two holes of one market must not join into a run that would read as a market that stopped.
      for (const market of MARKETS) {
        let run = 0;
        for (let day = 0; day < days; day++) {
          run = holes.has(`${market.id}|${day}`) ? run + 1 : 0;
          if (run === HIP3_SHARE_COVERAGE_DAYS - 1) holes.delete(`${market.id}|${day + 1}`);
        }
      }
      const built = buildShareCopy(shareRows(days, (market, day) => holes.has(`${market}|${day}`)), NOW, categoriesView());
      const share = built.share;
      if (!share) continue;
      for (const [measure, truth] of [[share.volume, TRUE_VOLUME_SHARE], [share.openInterest, TRUE_OI_SHARE]] as const) {
        for (const value of shares(measure)) {
          if (value === null) nulled++;
          else {
            kept++;
            expect(Math.abs(value - truth)).toBeLessThan(0.005);
          }
        }
      }
    }
    // Both happened many times: the check is not vacuous.
    expect(kept).toBeGreaterThan(5_000);
    expect(nulled).toBeGreaterThan(1_000);
  });
});

describe('the categories', () => {
  it('files native markets under crypto and a HIP-3 market without an entry under other, last, and drops none', () => {
    const { share, mix } = only(build(shareRows(40)));
    expect(mix.days).toHaveLength(HIP3_SHARE_MIX_DAYS);
    expect(mix.days.at(-1)).toBe(share.days.at(-1));
    expect(mix.categories.map((category) => category.key)).toEqual(['crypto', 'indices', 'commodities', 'fx', 'other']);
    const last = Object.fromEntries(mix.categories.map((category) => [category.key, category.volumeUsd.at(-1)]));
    expect(last).toEqual({ crypto: 1_000, indices: 200, commodities: 168, fx: 30, other: 2 });
    for (let i = 0; i < mix.days.length; i++) expect(mix.categories.reduce((sum, category) => sum + (category.volumeUsd[i] as number), 0)).toBeCloseTo(mix.totalUsd[i] as number, 6);
  });

  it('sums the open interest by category on the same days, with its own gaps', () => {
    const rows = shareRows(40);
    const { share, mix } = only(build(rows));
    expect(mix.openInterest.totalUsd).toEqual(share.openInterest.totalUsd.slice(-HIP3_SHARE_MIX_DAYS));
    for (let i = 0; i < mix.days.length; i++) expect(mix.categories.reduce((sum, category) => sum + (category.oiUsd[i] as number), 0)).toBeCloseTo(mix.openInterest.totalUsd[i] as number, 6);
    // The native side is `crypto`: worked out from the rows, not from the answer.
    const native = rows.filter((row) => row.dex === '').reduce((sum, row) => sum + (row.oiUsd.at(-1) ?? 0), 0);
    expect(mix.categories.find((category) => category.key === 'crypto')?.oiUsd.at(-1)).toBeCloseTo(native, 2);

    // Every open interest of one day unread: that day is a gap for it, and the volume of the day stands.
    const holed = rows.map((row) => ({ ...row, oiUsd: row.oiUsd.map((value, i) => (i === row.oiUsd.length - 3 ? null : value)) }));
    const other = only(build(holed)).mix;
    expect(other.openInterest.gap.at(-3)).toBe('markets_missing');
    expect(other.categories.every((category) => category.oiUsd.at(-3) === null)).toBe(true);
    expect(other.gap.at(-3)).toBeNull();
    expect(other.categories.map((category) => category.volumeUsd)).toEqual(mix.categories.map((category) => category.volumeUsd));
  });

  it('has no mix without a category list, and keeps the share', () => {
    const copy = buildShareCopy(shareRows(10), NOW, null);
    expect(copy.mix).toBeNull();
    const answer = hip3ShareSchema.parse(buildShareAnswer(copy, NOW));
    expect(answer.share.status).toBe('ok');
    expect(answer.mix).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.CATEGORIES_NO_COPY], data: null });
  });
});

describe('the blocks', () => {
  it('are ok with their source and read time, and fit the contract', () => {
    const answer = hip3ShareSchema.parse(buildShareAnswer(build(shareRows(20)), NOW));
    expect(answer.updatedAt).toBe(NOW);
    expect(answer.share).toMatchObject({ status: 'ok', readAt: NOW, source: ['liquidterminal'], reasons: [] });
    expect(answer.mix).toMatchObject({ status: 'ok', readAt: NOW - 60_000, source: ['liquidterminal', 'hyperliquid'], reasons: [] });
  });

  it('are partial over a gap and stale after two periods', () => {
    const copy = build(shareRows(20, dropOn(XYZ, [12])));
    expect(buildShareAnswer(copy, NOW).share).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.HISTORY_GAPS] });
    expect(buildShareAnswer(copy, NOW).mix).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.HISTORY_GAPS] });
    expect(buildShareAnswer(build(shareRows(20)), NOW + 31 * 60_000).share).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.HISTORY_STALE] });
  });

  it('are unavailable while the table holds no sampled day', () => {
    for (const rows of [[], shareRows(5).filter((row) => !row.market.includes(':'))]) {
      const answer = hip3ShareSchema.parse(buildShareAnswer(buildShareCopy(rows, NOW, categoriesView()), NOW));
      expect(answer.share).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.HISTORY_NO_ROWS], data: null });
      expect(answer.mix.status).toBe('unavailable');
    }
  });

  it('does not reach the days of a record older than the window and its lead', () => {
    const rows = shareRows(3).map((row) => ({ ...row, hours: row.hours.map((hour) => hour - 200 * DAY) }));
    expect(buildShareCopy(rows, NOW, categoriesView()).share).toBeNull();
  });
});
