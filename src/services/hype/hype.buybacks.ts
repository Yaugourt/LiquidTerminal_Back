import { FUND_LATEST_FILLS, FUND_SHARE_DAYS, HYPE_ASSISTANCE_FUND } from '../../constants/hype';
import type { BuybackDay, BuybackDays, BuybackPace, BuybackPrices, BuybackWindow, BuybacksBesideIncome, BuybacksShareOfVolume, HypeBuybacks } from '../../contracts/hype/buybacks';
import { HYPE_REASON } from '../../contracts/hype/status';
import { incomePart, makeBlock, pageOf, partOf } from './hype.blocks';
import { addDays, cents, dayOf, daysBetween, eachDay, hypeAmount, HOUR_MS, mean, median, ratio, sum } from './hype.days';
import type { FundDayLight, FundHour } from './hype.fund';
import type { FundHistoryState } from './hype.history';
import { isComplete } from './hype.income';
import { fullDayCloses, fullDayRanges, type HypeInputs } from './hype.inputs';
import { averageEntryOf, flagIncome, otherTokensOf, seriesOf, todayBar } from './hype.overview';

const dayRow = (d: FundDayLight): BuybackDay => ({
  day: d.day,
  usd: cents(d.usd),
  hype: d.hype,
  fills: d.fills,
  averagePriceUsd: ratio(d.usd, d.hype),
  firstFillAt: d.firstFillAt,
  lastFillAt: d.lastFillAt,
  source: d.source,
  readAt: d.readAt,
});

/** The figures of a span over the days of it read whole. */
export function buybackWindow(key: BuybackWindow['key'], read: readonly BuybackDay[], from: string, to: string): BuybackWindow {
  const days = read.filter((d) => d.day >= from && d.day <= to);
  const usd = days.map((d) => d.usd);
  const largest = days.reduce<BuybackDay | null>((best, d) => (best === null || d.usd > best.usd ? d : best), null);
  const priced = days.filter((d) => d.averagePriceUsd !== null);
  const extreme = (better: (a: number, b: number) => boolean): { day: string; usd: number } | null => {
    const best = priced.reduce<BuybackDay | null>((b, d) => (b === null || better(d.averagePriceUsd!, b.averagePriceUsd!) ? d : b), null);
    return best && { day: best.day, usd: best.averagePriceUsd! };
  };
  const rounded = (n: number | null): number | null => (n === null ? null : cents(n));
  const totalUsd = sum(usd);
  const totalHype = sum(days.map((d) => d.hype));
  return {
    key,
    from,
    to,
    daysExpected: daysBetween(from, to),
    daysRead: days.length,
    totalUsd: cents(totalUsd),
    totalHype: hypeAmount(totalHype),
    averagePriceUsd: ratio(totalUsd, totalHype),
    meanDayUsd: rounded(mean(usd)),
    meanDayWithoutLargestUsd: largest && days.length > 1 ? cents((totalUsd - largest.usd) / (days.length - 1)) : null,
    medianDayUsd: rounded(median(usd)),
    meanDayHype: mean(days.map((d) => d.hype)),
    medianDayHype: median(days.map((d) => d.hype)),
    largestDay: largest && { day: largest.day, usd: largest.usd, hype: largest.hype },
    lowestPriceDay: extreme((a, b) => a < b),
    highestPriceDay: extreme((a, b) => a > b),
  };
}

/** Days of the span not read whole, as ranges of one reason. A day older than every one the free API gave is past its reach. */
export function missingRanges(stored: readonly FundDayLight[], from: string, to: string): BuybackDays['missing'] {
  const byDay = new Map(stored.map((d) => [d.day, d]));
  const oldestFree = stored.find((d) => d.complete && d.source === 'hyperliquid')?.day;
  const ranges: BuybackDays['missing'] = [];
  for (const day of eachDay(from, to)) {
    const row = byDay.get(day);
    if (row?.complete) continue;
    let reason: string = HYPE_REASON.DAY_NOT_READ_YET;
    if (row) reason = row.unverified.fills > 0 ? HYPE_REASON.DAY_UNVERIFIED : HYPE_REASON.DAY_INCOMPLETE;
    else if (oldestFree !== undefined && day < oldestFree) reason = HYPE_REASON.DAY_BEYOND_FREE_HISTORY;
    const last = ranges[ranges.length - 1];
    if (last && last.reason === reason && addDays(last.to, 1) === day) {
      last.to = day;
      last.days++;
    } else ranges.push({ from: day, to: day, days: 1, reason });
  }
  return ranges;
}

/** The span starts at the first day stored whole, or at the start of the history fill once it is on. */
const spanFrom = (stored: readonly FundDayLight[], history: FundHistoryState): string | null => {
  const first = stored.find((d) => d.complete)?.day;
  if (first === undefined) return null;
  return history.state !== 'off' && history.from < first ? history.from : first;
};

const PACE_HOURS = { '24h': 24, '7d': 168, '30d': 720 } as const;

/** Buys by the hour: the stored hours of the days read whole, then those of the running day up to now. */
export function paceOf(stored: readonly FundHour[], today: { at: number; hours: FundHour[] } | null, now: number): BuybackPace {
  const current = Math.floor(now / HOUR_MS) * HOUR_MS;
  // The hours of the running day that were over when it was read are closed; the later ones are not known yet.
  const readTo = today ? Math.floor(today.at / HOUR_MS) * HOUR_MS : 0;
  const hours = [...stored.map((h) => ({ ...h, inProgress: false })), ...(today?.hours ?? []).filter((h) => h.at <= readTo).map((h) => ({ ...h, inProgress: h.at === readTo }))];
  return {
    windows: (Object.keys(PACE_HOURS) as (keyof typeof PACE_HOURS)[]).map((key) => {
      const from = current - (PACE_HOURS[key] - 1) * HOUR_MS;
      const closed = hours.filter((h) => h.at >= from && h.at < current && !h.inProgress);
      const busiest = closed.reduce<FundHour | null>((best, h) => (h.usd > (best?.usd ?? 0) ? h : best), null);
      const meanHour = mean(closed.map((h) => h.usd));
      return {
        key,
        from,
        closedHours: closed.length,
        hoursNotRead: PACE_HOURS[key] - 1 - closed.length,
        meanHourUsd: meanHour === null ? null : cents(meanHour),
        busiestHour: busiest && { at: busiest.at, usd: cents(busiest.usd), hype: busiest.hype, fills: busiest.fills },
        hoursWithoutBuy: closed.filter((h) => h.fills === 0).length,
      };
    }),
    hours: hours.filter((h) => h.at >= current - (PACE_HOURS['30d'] - 1) * HOUR_MS).map((h) => ({ at: h.at, usd: cents(h.usd), hype: h.hype, fills: h.fills, inProgress: h.inProgress })),
  };
}

function hoursOfToday(inputs: HypeInputs): { at: number; hours: FundHour[] } | null {
  const { fundToday, now } = inputs;
  if (!fundToday || fundToday.data.day !== dayOf(now)) return null;
  const start = Date.parse(`${fundToday.data.day}T00:00:00Z`);
  const hours = Array.from({ length: 24 }, (_, h): FundHour => ({ at: start + h * HOUR_MS, hype: 0, usd: 0, fills: 0 }));
  for (const [time, px, sz] of fundToday.data.fills) {
    const hour = hours[Math.floor((time - start) / HOUR_MS)];
    hour.hype = hypeAmount(hour.hype + sz);
    hour.usd += px * sz;
    hour.fills++;
  }
  return { at: fundToday.readAt, hours };
}

/** The fund's buys over the HYPE/USDC volume, on the days both are known. Null when there is none. */
export function shareOfVolume(stored: readonly FundDayLight[], volumes: ReadonlyMap<string, number>, span: { from: string; to: string }, flag: (reason: string) => void): BuybacksShareOfVolume | null {
  const from = [span.from, addDays(span.to, 1 - FUND_SHARE_DAYS)].sort()[1];
  const bought = new Map(stored.filter((d) => d.complete).map((d) => [d.day, d.hype]));
  const days: BuybacksShareOfVolume['days'] = [];
  const daysLeftOut: string[] = [];
  for (const day of eachDay(from, span.to)) {
    const boughtHype = bought.get(day);
    const volumeHype = volumes.get(day) ?? 0;
    // A day without a trade has no share: 0 over 0 is not 0.
    if (boughtHype !== undefined && volumeHype > 0) days.push({ day, boughtHype, volumeHype, share: boughtHype / volumeHype });
    else {
      daysLeftOut.push(day);
      flag(boughtHype === undefined ? HYPE_REASON.FUND_DAYS_MISSING : HYPE_REASON.VOLUME_NO_DATA);
    }
  }
  if (days.length === 0) return null;
  const boughtHype = hypeAmount(sum(days.map((d) => d.boughtHype)));
  const volumeHype = hypeAmount(sum(days.map((d) => d.volumeHype)));
  const extreme = (better: (a: number, b: number) => boolean): { day: string; share: number } => {
    const { day, share } = days.reduce((best, d) => (better(d.share, best.share) ? d : best));
    return { day, share };
  };
  return {
    pair: 'HYPE/USDC',
    from,
    to: span.to,
    days,
    daysLeftOut,
    totals: { days: days.length, boughtHype, volumeHype, share: boughtHype / volumeHype },
    medianShare: median(days.map((d) => d.share))!,
    highest: extreme((a, b) => a > b),
    lowest: extreme((a, b) => a < b),
  };
}

/** The price paid each day beside the day's own prices. Null when no day has both. */
export function pricesOf(read: readonly BuybackDay[], candles: NonNullable<HypeInputs['candles']>, flag: (reason: string) => void): BuybackPrices | null {
  const closes = fullDayCloses(candles.data.hype, candles.readAt);
  const ranges = fullDayRanges(candles.data.hypeRange, candles.readAt);
  const days: BuybackPrices['days'] = [];
  const daysLeftOut: string[] = [];
  for (const d of read) {
    // A day without a buy has no price: it is in the table of days, not here.
    if (d.averagePriceUsd === null) continue;
    const [closeUsd, before, range] = [closes.get(d.day), closes.get(addDays(d.day, -1)), ranges.get(d.day)];
    if (closeUsd === undefined || !range) {
      daysLeftOut.push(d.day);
      continue;
    }
    days.push({ day: d.day, boughtHype: d.hype, boughtUsd: d.usd, averagePriceUsd: d.averagePriceUsd, highUsd: range.high, lowUsd: range.low, closeUsd, change: before ? closeUsd / before - 1 : null });
  }
  if (days.length === 0) return null;
  if (daysLeftOut.length > 0) flag(HYPE_REASON.RANGE_NO_DATA);
  const meanPlaceInRange = mean(days.filter((d) => d.highUsd > d.lowUsd).map((d) => (d.averagePriceUsd - d.lowUsd) / (d.highUsd - d.lowUsd)));
  return { pair: 'HYPE/USDC', days, daysLeftOut, meanPlaceInRange };
}

/** The fund's buys and the income of the same days. Null when no day has both, and `because` then says which side lacks it. */
function besideIncome(inputs: HypeInputs, flag: (reason: string) => void, because: (reason: string) => void): BuybacksBesideIncome | null {
  const series = seriesOf(inputs);
  if (!series) return null;
  const shown = series.days.slice(-30);
  const bought = new Map(inputs.fundDays!.data.days.filter((d) => d.complete).map((d) => [d.day, d.usd]));
  const boughtOn = shown.filter((d) => bought.has(d.day));
  const both = boughtOn.filter(isComplete);
  if (both.length === 0) {
    // The days of the fund are read and none of them has its whole income: it is the income that is missing, not the fund.
    if (boughtOn.length > 0) flagIncome(inputs, boughtOn, because);
    else if (bought.size > 0) because(HYPE_REASON.FUND_DAYS_MISSING);
    return null;
  }
  const days = both.map((d) => ({
    day: d.day,
    boughtUsd: cents(bought.get(d.day)!),
    measuredExcludingReserveUsd: d.measuredExcludingReserveUsd,
    estimatedUsd: d.estimatedUsd,
    reserveUsd: d.reserveUsd,
  }));
  const daysLeftOut = shown.filter((d) => !both.includes(d)).map((d) => d.day);
  if (boughtOn.length < shown.length) flag(HYPE_REASON.FUND_DAYS_MISSING);
  flagIncome(inputs, boughtOn, flag);
  const total = (pick: (d: (typeof both)[number]) => number): number => cents(sum(both.map(pick)));
  return {
    days,
    totals: {
      days: days.length,
      boughtUsd: cents(sum(days.map((d) => d.boughtUsd))),
      incomeUsd: total((d) => d.totalUsd),
      incomeExcludingReserveUsd: total((d) => d.totalExcludingReserveUsd),
      measuredUsd: total((d) => d.measuredUsd),
      estimatedUsd: total((d) => d.estimatedUsd),
      reserveUsd: total((d) => d.reserveUsd),
    },
    daysLeftOut,
  };
}

export function buildHypeBuybacks(inputs: HypeInputs, history: FundHistoryState): HypeBuybacks {
  const { now, spot, token, fund, fundDays, candles, income } = inputs;
  // A copy of the running day from before midnight says nothing of today: it is as if there were none.
  const running = inputs.fundToday?.data.day === dayOf(now) ? inputs.fundToday : null;
  const part = {
    spot: partOf('spot', spot, now),
    token: partOf('token', token, now),
    fund: partOf('fund', fund, now),
    fundDays: partOf('fundDays', fundDays, now),
    fundToday: partOf('fundToday', running, now),
    candles: partOf('candles', candles, now),
    income: incomePart(income, now),
  };
  const stored = fundDays?.data.days ?? [];
  const read = stored.filter((d) => d.complete);
  const yesterday = addDays(dayOf(now), -1);
  const from = spanFrom(stored, history);
  /** Where the days came from, beside our own table. */
  const origins = [...new Set(read.map((d) => d.source))];

  const blocks = {
    glance: makeBlock([part.fund], [part.spot, part.token, part.fundDays, part.fundToday], ({ note }) => {
      const f = fund!.data;
      const price = spot?.data.mark ?? null;
      const entry = averageEntryOf(f);
      const all = from && read.length ? buybackWindow('all', read.map(dayRow), from, yesterday) : null;
      if (all && all.daysRead < all.daysExpected) note(HYPE_REASON.FUND_DAYS_MISSING);
      const today = todayBar(running, now);
      return {
        address: HYPE_ASSISTANCE_FUND,
        heldHype: f.hype,
        shareOfMaxSupply: token ? f.hype / token.data.max : null,
        priceUsd: price,
        valueUsd: price === null ? null : f.hype * price,
        averageEntry: entry,
        unrealisedUsd: price === null || entry === null ? null : f.hype * price - entry.costBasisUsd,
        otherTokens: spot ? otherTokensOf(f, spot.data) : null,
        bought: all && { from: all.from, to: all.to, daysRead: all.daysRead, daysExpected: all.daysExpected, usd: all.totalUsd, hype: all.totalHype, averagePriceUsd: all.averagePriceUsd },
        today: today && {
          day: today.day,
          usd: today.usd,
          hype: today.hype,
          fills: today.fills,
          averagePriceUsd: ratio(today.usd, today.hype),
          readAt: today.readAt,
          lastFillAt: today.lastFillAt,
        },
      };
    }),

    days: makeBlock([part.fundDays], [], ({ flag, note, source }) => {
      if (from === null) return null;
      origins.forEach(source);
      const days = read.map(dayRow);
      const missing = missingRanges(stored, from, yesterday);
      if (missing.length > 0) flag(HYPE_REASON.FUND_DAYS_MISSING);
      const unverifiedDays = stored.filter((d) => d.unverified.fills > 0).map((d) => ({ day: d.day, ...d.unverified, usd: cents(d.unverified.usd) }));
      if (unverifiedDays.length > 0) note(HYPE_REASON.FUND_FILLS_UNVERIFIED);
      const start = (n: number): string => addDays(yesterday, 1 - n);
      return {
        days,
        missing,
        unverifiedDays,
        coverage: { from, to: yesterday, daysExpected: daysBetween(from, yesterday), daysRead: days.length },
        windows: [buybackWindow('7d', days, start(7), yesterday), buybackWindow('30d', days, start(30), yesterday), buybackWindow('all', days, from, yesterday)],
        history: { state: history.state, from: history.from },
      };
    }),

    shareOfVolume: makeBlock(
      [part.fundDays, part.candles],
      [],
      ({ flag, source }) => {
        if (from === null) return null;
        origins.forEach(source);
        // The day in progress when the candles were read has a partial volume, even in a copy kept past midnight.
        return shareOfVolume(stored, fullDayCloses(candles!.data.hypeVolume ?? [], candles!.readAt), { from, to: yesterday }, flag);
      },
      from === null ? HYPE_REASON.FUND_DAYS_NO_DATA : HYPE_REASON.VOLUME_NO_DATA
    ),

    pace: makeBlock([part.fundDays], [part.fundToday], ({ flag, source }) => {
      const today = hoursOfToday(inputs);
      if (fundDays!.data.hours.length === 0 && !today) return null;
      origins.forEach(source);
      const pace = paceOf(fundDays!.data.hours, today, now);
      if (pace.windows.some((w) => w.hoursNotRead > 0)) flag(HYPE_REASON.FUND_DAYS_MISSING);
      return pace;
    }),

    besideIncome: makeBlock([part.fundDays, part.income], [part.candles], ({ flag, because, source }) => {
      origins.forEach(source);
      return besideIncome(inputs, flag, because);
    }),

    executions: makeBlock([part.fundDays], [], ({ flag, source }) => {
      const { executions } = fundDays!.data;
      if (executions.every((w) => w.fills === 0)) return null;
      origins.forEach(source);
      if (executions.some((w) => w.daysRead < w.daysExpected)) flag(HYPE_REASON.FUND_DAYS_MISSING);
      return { windows: executions };
    }),

    latest: makeBlock([part.fundToday], [], () => ({
      fills: running!.data.fills
        .slice(-FUND_LATEST_FILLS)
        .reverse()
        .map(([at, priceUsd, hype]) => ({ at, hype, priceUsd, usd: cents(priceUsd * hype) })),
    })),

    prices: makeBlock(
      [part.fundDays, part.candles],
      [],
      ({ flag, source }) => {
        origins.forEach(source);
        return pricesOf(read.map(dayRow), candles!, flag);
      },
      read.length === 0 ? HYPE_REASON.FUND_DAYS_NO_DATA : HYPE_REASON.RANGE_NO_DATA
    ),
  };
  return { page: pageOf(blocks), ...blocks };
}
