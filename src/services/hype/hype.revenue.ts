import { INCOME_ORIGINS, type IncomeDay, type IncomeOrigin, type OriginMeta } from '../../contracts/hype/shared';
import type { HypeRevenue, RevenueDaily, RevenueQuarters, RevenueRecipients, RevenueStatement } from '../../contracts/hype/revenue';
import { HYPE_REASON } from '../../contracts/hype/status';
import { incomePart, makeBlock, pageOf, partOf } from './hype.blocks';
import { cents, dayOf, daysBetween, hypeAmount, mean, median, sum } from './hype.days';
import { daysOfWindow, incomeWindow, INCOME_WINDOWS, isComplete, sumByOrigin, totalsOf, valuedHype, type IncomeSeries } from './hype.income';
import { fullDayRanges, type HypeInputs } from './hype.inputs';
import { flagIncome, reserveBlock, seriesOf } from './hype.overview';

const rounded = (n: number | null): number | null => (n === null ? null : cents(n));

function dailyOf({ days }: IncomeSeries, btc: ReturnType<typeof fullDayRanges>): RevenueDaily {
  const usd = (origin: IncomeOrigin): (number | null)[] => days.map((d) => d.byOrigin[origin]);
  const hype = (origin: keyof IncomeDay['hype']): (number | null)[] => days.map((d) => d.hype[origin]);
  /** A day that lacks an origin has no total: its known part alone would read as a fall. */
  const whole = (pick: (d: IncomeDay) => number): (number | null)[] => days.map((d) => (isComplete(d) ? pick(d) : null));
  return {
    days: days.map((d) => d.day),
    usd: { perp: usd('perp'), spot: usd('spot'), hip1: usd('hip1'), hip3: usd('hip3'), hip4: usd('hip4'), priority: usd('priority'), reserve: usd('reserve') },
    hype: { hip1: hype('hip1'), hip3: hype('hip3'), priority: hype('priority') },
    closeUsd: days.map((d) => d.closeUsd),
    btcRange: days.map(({ day }) => {
      const range = btc.get(day);
      return range ? (range.high - range.low) / range.low : null;
    }),
    measured: whole((d) => d.measuredUsd),
    estimated: whole((d) => d.estimatedUsd),
    total: whole((d) => d.totalUsd),
    totalExcludingReserve: whole((d) => d.totalExcludingReserveUsd),
    incompleteDays: days.filter((d) => !isComplete(d)).map(({ day, missing }) => ({ day, missing })),
    stats: INCOME_WINDOWS.map((key) => {
      const complete = daysOfWindow(days, key).filter(isComplete);
      const values = complete.map((d) => d.totalExcludingReserveUsd);
      const extreme = (better: (a: number, b: number) => boolean): { day: string; usd: number } | null => {
        const best = complete.reduce<IncomeDay | null>((b, d) => (b === null || better(d.totalExcludingReserveUsd, b.totalExcludingReserveUsd) ? d : b), null);
        return best && { day: best.day, usd: best.totalExcludingReserveUsd };
      };
      return {
        key,
        completeDays: complete.length,
        meanUsd: rounded(mean(complete.map((d) => d.totalUsd))),
        meanExcludingReserveUsd: rounded(mean(values)),
        medianExcludingReserveUsd: rounded(median(values)),
        lowestExcludingReserve: extreme((a, b) => a < b),
        highestExcludingReserve: extreme((a, b) => a > b),
      };
    }),
  };
}

const paidInHype = (origin: IncomeOrigin): origin is 'hip1' | 'hip3' | 'priority' => origin === 'hip1' || origin === 'hip3' || origin === 'priority';

function statementOf({ days, origins }: IncomeSeries): RevenueStatement {
  const windows = INCOME_WINDOWS.map((key) => ({ key, days: daysOfWindow(days, key) }));
  const totals = windows.map((w) => ({ key: w.key, ...totalsOf(w.days.map((d) => d.byOrigin)) }));
  const cellOf = (meta: OriginMeta, i: number): RevenueStatement['rows'][number]['cells'][number] => {
    const { key, days: inside } = windows[i];
    const usd = sumByOrigin(inside)[meta.origin];
    let reason: string | null = null;
    if (usd === null) reason = inside.some((d) => d.missing.includes(meta.origin)) ? HYPE_REASON.ORIGIN_NOT_READ : HYPE_REASON.ORIGIN_BEFORE_FIRST_DAY;
    return {
      key,
      usd,
      share: usd === null || totals[i].totalUsd <= 0 ? null : usd / totals[i].totalUsd,
      hype: paidInHype(meta.origin) ? valuedHype(inside, meta.origin) : null,
      reason,
    };
  };
  return {
    windows: windows.map(({ key, days: inside }) => ({ key, from: inside[0].day, to: inside[inside.length - 1].day, days: inside.length })),
    rows: INCOME_ORIGINS.map((origin) => origins.find((m) => m.origin === origin)!).map((meta) => ({ ...meta, cells: windows.map((_, i) => cellOf(meta, i)) })),
    totals,
  };
}

function quartersOf({ days }: IncomeSeries): RevenueQuarters {
  const byQuarter = new Map<string, IncomeDay[]>();
  for (const day of days) {
    const quarter = `${day.day.slice(0, 4)}-Q${Math.ceil(Number(day.day.slice(5, 7)) / 3)}`;
    byQuarter.set(quarter, [...(byQuarter.get(quarter) ?? []), day]);
  }
  return {
    quarters: [...byQuarter].map(([quarter, inside]) => {
      const [year, q] = [Number(quarter.slice(0, 4)), Number(quarter.slice(6))];
      const first = dayOf(Date.UTC(year, (q - 1) * 3, 1));
      const last = dayOf(Date.UTC(year, q * 3, 0));
      const [from, to] = [inside[0].day, inside[inside.length - 1].day];
      return { quarter, from, to, whole: from === first && to === last, days: inside.length, completeDays: inside.filter(isComplete).length, ...totalsOf(inside.map((d) => d.byOrigin)), byOrigin: sumByOrigin(inside) };
    }),
  };
}

/** Over the last 30 days of the income at most: what the fund bought and what was burned as priority fees, on the same days. */
function recipientsOf({ days }: IncomeSeries, inputs: HypeInputs, flag: (reason: string) => void): RevenueRecipients | null {
  const bought = new Map(inputs.fundDays!.data.days.filter((d) => d.complete).map((d) => [d.day, d]));
  const shown = days.slice(-30);
  const first = shown.findIndex((d) => bought.has(d.day));
  if (first < 0) return null;
  const span = shown.slice(first);
  const both = span.filter((d) => bought.has(d.day));
  if (both.length < span.length) flag(HYPE_REASON.FUND_DAYS_MISSING);
  if (both.some((d) => d.missing.includes('priority'))) flag(HYPE_REASON.INCOME_DAYS_INCOMPLETE);
  const burned = valuedHype(both, 'priority');
  const [from, to] = [span[0].day, span[span.length - 1].day];
  const notPublished = (key: 'hlpVault' | 'deployers') => ({ key, hype: null, usd: null, valuation: null, reason: HYPE_REASON.RECIPIENT_NOT_PUBLISHED });
  return {
    from,
    to,
    daysRead: both.length,
    daysExpected: daysBetween(from, to),
    rows: [
      { key: 'assistanceFund', hype: hypeAmount(sum(both.map((d) => bought.get(d.day)!.hype))), usd: cents(sum(both.map((d) => bought.get(d.day)!.usd))), valuation: 'paid', reason: null },
      { key: 'burnedPriority', hype: burned?.hype ?? null, usd: burned?.usd ?? null, valuation: burned ? 'dayClose' : null, reason: burned ? null : HYPE_REASON.ORIGIN_NOT_READ },
      notPublished('hlpVault'),
      notPublished('deployers'),
    ],
  };
}

export function buildHypeRevenue(inputs: HypeInputs): HypeRevenue {
  const { now } = inputs;
  const income = incomePart(inputs.income, now);
  const candles = partOf('candles', inputs.candles, now);
  const fundDays = partOf('fundDays', inputs.fundDays, now);
  const series = seriesOf(inputs);
  const none = HYPE_REASON.INCOME_NO_DATA;
  const block = <T>(build: (s: IncomeSeries) => T) =>
    makeBlock(
      [income],
      [candles],
      ({ flag, note }) => {
        if (!series) return null;
        flagIncome(inputs, series.days, flag, note);
        return build(series);
      },
      none
    );

  const blocks = {
    windows: block((s) => ({ lastDay: s.days[s.days.length - 1].day, windows: INCOME_WINDOWS.map((key) => incomeWindow(s.days, key)), origins: s.origins })),
    daily: block((s) => dailyOf(s, inputs.candles ? fullDayRanges(inputs.candles.data.btcRange, inputs.candles.readAt) : new Map())),
    statement: block(statementOf),
    quarters: block(quartersOf),
    recipients: makeBlock([income, fundDays], [candles], ({ flag, source }) => {
      [...new Set((inputs.fundDays?.data.days ?? []).map((d) => d.source))].forEach(source);
      return series && recipientsOf(series, inputs, flag);
    }),
    reserveYield: reserveBlock(inputs),
  };
  return { page: pageOf(blocks), ...blocks };
}
