import {
  INCOME_ORIGINS,
  type ByOrigin,
  type IncomeDay,
  type IncomeOrigin,
  type IncomeTotals,
  type IncomeWindow,
  type IncomeWindowKey,
  type OriginMeta,
  type ReserveYield,
  type ValuedHype,
} from '../../contracts/hype/shared';
import { FEED_SOURCE } from './hype.blocks';
import { addDays, cents, daysBetween, DAY_MS, dayOf, dayStart, eachDay, hypeAmount, mean, msOfDay, sum } from './hype.days';
import { isFeedStale, type IncomeCopy, type IncomeFeed, type LedgerCopy } from './hype.inputs';

/* The protocol's income by origin and UTC day, valued and summed. Pure. */

const RULES: Record<IncomeOrigin, Pick<OriginMeta, 'family' | 'basis' | 'rule'> & { feed: IncomeFeed }> = {
  perp: { family: 'fees', basis: 'measured', rule: 'counted', feed: 'perpSpot' },
  spot: { family: 'fees', basis: 'estimated', rule: 'doubledShare', feed: 'perpSpot' },
  hip1: { family: 'auctions', basis: 'measured', rule: 'paidAndDayClose', feed: 'hip1' },
  hip3: { family: 'auctions', basis: 'estimated', rule: 'dayClose', feed: 'hip3' },
  hip4: { family: 'fees', basis: 'measured', rule: 'counted', feed: 'hip4' },
  priority: { family: 'priority', basis: 'estimated', rule: 'dayClose', feed: 'priority' },
  reserve: { family: 'reserve', basis: 'measured', rule: 'paid', feed: 'reserve' },
};
/** Origins paid in HYPE, for all or part. */
type HypeOrigin = 'hip1' | 'hip3' | 'priority';
const HYPE_ORIGINS: HypeOrigin[] = ['hip1', 'hip3', 'priority'];

export interface IncomeSeries {
  /** Every UTC day from the first event to the last day of perps and spot, none skipped. */
  days: IncomeDay[];
  origins: OriginMeta[];
}

/** The last day a list is known for: the last it fills for a daily feed, the last full day before its reading for a list of events. */
function lastKnownDay(feed: IncomeFeed, days: string[], readAt: number | null, end: string): string {
  const filled = days[days.length - 1];
  if (feed === 'perpSpot' || feed === 'priority') return filled < end ? filled : end;
  if (readAt === null) return end;
  const read = dayOf(dayStart(readAt) - DAY_MS);
  return read < end ? read : end;
}

/**
 * The days of the income, each origin in dollars. HYPE amounts are valued at the close of their own UTC day. An origin
 * is null, never 0, before its first known day, when it was not read, or once its feed had stopped; it is then in `missing`
 * too, unless nothing says it had started. Null when perps and spot were never read: they are 97 % of the total and bound the days.
 */
export function incomeSeries(copy: IncomeCopy, closes: ReadonlyMap<string, number>, now: number): IncomeSeries | null {
  const main = copy.perpSpot ? Object.keys(copy.perpSpot.rows).sort() : [];
  if (main.length === 0) return null;
  const end = main[main.length - 1];
  const spans = new Map<IncomeOrigin, { first: string; last: string } | null>();
  for (const origin of INCOME_ORIGINS) {
    const { feed } = RULES[origin];
    const list = copy[feed];
    const days = list ? Object.keys(list.rows).sort() : [];
    spans.set(origin, list && days[0] <= end ? { first: days[0], last: lastKnownDay(feed, days, list.readAt, end) } : null);
  }
  const start = [...spans.values()].reduce((min, span) => (span && span.first < min ? span.first : min), main[0]);

  const days = eachDay(start, end).map((day): IncomeDay => {
    const closeUsd = closes.get(day) ?? null;
    const byOrigin = {} as ByOrigin;
    const hype: IncomeDay['hype'] = { hip1: null, hip3: null, priority: null };
    const missing: IncomeOrigin[] = [];
    for (const origin of INCOME_ORIGINS) {
      const span = spans.get(origin);
      const { feed } = RULES[origin];
      byOrigin[origin] = null;
      if (!span) {
        // Never read: it may have had income that day, so the day says it lacks it.
        if (copy[feed] === null) missing.push(origin);
        continue;
      }
      if (day < span.first) {
        // Perps and spot earned fees before their counter's first point; for the others nothing says they had started.
        if (feed === 'perpSpot') missing.push(origin);
        continue;
      }
      const row = copy[feed]!.rows[day];
      // A hole in the fee counter or in the daily burn is a day not known; a day without an auction or a payment is a true 0.
      const daily = feed === 'perpSpot' || feed === 'priority';
      if (day > span.last || (daily && !row)) {
        missing.push(origin);
        continue;
      }
      const amounts = row ?? [0, 0];
      if (origin === 'perp' || origin === 'hip4' || origin === 'reserve') byOrigin[origin] = cents(amounts[0]);
      else if (origin === 'spot') byOrigin.spot = cents(amounts[1]);
      else {
        const paidInHype = origin === 'hip1' ? amounts[1] : amounts[0];
        const paidInDollars = origin === 'hip1' ? amounts[0] : 0;
        hype[origin] = hypeAmount(paidInHype);
        if (paidInHype > 0 && closeUsd === null) missing.push(origin);
        else byOrigin[origin] = cents(paidInDollars + paidInHype * (closeUsd ?? 0));
      }
    }
    return { day, ...totalsOf([byOrigin]), byOrigin, hype, closeUsd, missing };
  });

  const origins = INCOME_ORIGINS.map((origin): OriginMeta => {
    const { feed, ...rule } = RULES[origin];
    const span = spans.get(origin) ?? null;
    const readAt = copy[feed]?.readAt ?? null;
    let state: OriginMeta['state'] = 'ok';
    if (copy[feed] === null) state = 'not_read';
    else if (isFeedStale(feed, readAt, now)) state = 'stale';
    else if (span && span.last < end) state = 'behind';
    return { origin, ...rule, state, source: FEED_SOURCE[feed], readAt, firstDay: span?.first ?? null, lastDay: span?.last ?? null };
  });
  return { days, origins };
}

export function totalsOf(days: readonly ByOrigin[]): IncomeTotals {
  let [measured, estimated, reserve] = [0, 0, 0];
  for (const day of days) {
    for (const origin of INCOME_ORIGINS) {
      const usd = day[origin] ?? 0;
      if (origin === 'reserve') reserve += usd;
      else if (RULES[origin].basis === 'measured') measured += usd;
      else estimated += usd;
    }
  }
  return {
    measuredUsd: cents(measured + reserve),
    measuredExcludingReserveUsd: cents(measured),
    estimatedUsd: cents(estimated),
    reserveUsd: cents(reserve),
    totalUsd: cents(measured + reserve + estimated),
    totalExcludingReserveUsd: cents(measured + estimated),
  };
}

/** HYPE came in that day and nothing says at what price: the day has income, of an amount not known. */
const paidUnpriced = (day: IncomeDay, origin: IncomeOrigin): boolean =>
  day.byOrigin[origin] === null && (HYPE_ORIGINS as readonly IncomeOrigin[]).includes(origin) && (day.hype[origin as HypeOrigin] ?? 0) > 0;

/**
 * The dollars of each origin over `days`, from the days it is known. Null when it is known for none, and when the known
 * ones add up to 0 while HYPE that could not be priced came in on another: there was income, so a 0 would be false.
 */
export function sumByOrigin(days: readonly IncomeDay[]): ByOrigin {
  const out = {} as ByOrigin;
  for (const origin of INCOME_ORIGINS) {
    const known = days.map((d) => d.byOrigin[origin]).filter((v): v is number => v !== null);
    const total = cents(sum(known));
    out[origin] = known.length === 0 || (total === 0 && days.some((d) => paidUnpriced(d, origin))) ? null : total;
  }
  return out;
}

/** The HYPE an origin brought over `days`, its dollars at each day's close, and the first and last closes used. Null when it brought none. */
export function valuedHype(days: readonly IncomeDay[], origin: HypeOrigin): ValuedHype | null {
  const paid = days.filter((d) => (d.hype[origin] ?? 0) > 0);
  if (paid.length === 0) return null;
  const valued = paid.filter((d) => d.closeUsd !== null);
  return {
    hype: hypeAmount(sum(paid.map((d) => d.hype[origin]!))),
    // A day without a close leaves the dollars unknown rather than short.
    usd: valued.length === paid.length ? cents(sum(valued.map((d) => d.hype[origin]! * d.closeUsd!))) : null,
    valuation: 'dayClose',
    valuedFrom: valued[0]?.day ?? null,
    valuedTo: valued[valued.length - 1]?.day ?? null,
  };
}

export const isComplete = (day: IncomeDay): boolean => day.missing.length === 0;

const WINDOW_DAYS: Record<IncomeWindowKey, number> = { lastFullDay: 1, '7d': 7, '30d': 30, '52w': 364, all: Infinity };
export const INCOME_WINDOWS = Object.keys(WINDOW_DAYS) as IncomeWindowKey[];
export const daysOfWindow = (days: readonly IncomeDay[], key: IncomeWindowKey): IncomeDay[] => (Number.isFinite(WINDOW_DAYS[key]) ? days.slice(-WINDOW_DAYS[key]) : [...days]);

export function incomeWindow(all: readonly IncomeDay[], key: IncomeWindowKey): IncomeWindow {
  const days = daysOfWindow(all, key);
  const complete = days.filter(isComplete);
  const perDay = (field: 'totalUsd' | 'totalExcludingReserveUsd'): number | null => {
    const value = mean(complete.map((d) => d[field]));
    return value === null ? null : cents(value);
  };
  return {
    key,
    from: days[0].day,
    to: days[days.length - 1].day,
    days: days.length,
    completeDays: complete.length,
    ...totalsOf(days.map((d) => d.byOrigin)),
    perDayUsd: perDay('totalUsd'),
    perDayExcludingReserveUsd: perDay('totalExcludingReserveUsd'),
    byOrigin: sumByOrigin(days),
    hypeAmounts: Object.fromEntries(HYPE_ORIGINS.map((origin) => [origin, valuedHype(days, origin)])) as IncomeWindow['hypeAmounts'],
  };
}

/* The reserve yield: the payments, and the next one by the rule the past ones suggest. */

const RULE = { firstDate: '2026-08-27', intervalDates: 30, payoutLagDays: 8 } as const;

const intervalAt = (index: number): { index: number; from: string; to: string; dueDay: string } => {
  const from = addDays(RULE.firstDate, (index - 1) * RULE.intervalDates);
  const to = addDays(from, RULE.intervalDates - 1);
  // Paid 8 days after the interval's last date: 25 Sep gives 3 Oct 2026, the day the first payment landed.
  return { index, from, to, dueDay: addDays(to, RULE.payoutLagDays) };
};

/** How far from the day the rule gives a payment may land and still be that interval's. */
const MATCH_DAYS = 5;

export function reserveYield(ledger: LedgerCopy, now: number): ReserveYield {
  // Two sends on one UTC day are one payment in two parts: the days, not the sends, are what the schedule speaks of.
  const byDay = new Map<string, { at: number; usd: number }>();
  for (const send of [...ledger.payments].sort((a, b) => a.at - b.at)) {
    const day = dayOf(send.at);
    byDay.set(day, { at: send.at, usd: (byDay.get(day)?.usd ?? 0) + send.usd });
  }
  let matching = 0;
  let lastIndex = 0;
  let sentNextDay = 0;
  const payments = [...byDay].map(([day, { at, usd }]) => {
    const index = Math.max(1, Math.round((msOfDay(day) - msOfDay(intervalAt(1).dueDay)) / DAY_MS / RULE.intervalDates) + 1);
    const interval = intervalAt(index);
    const off = Math.abs(daysBetween(interval.dueDay, day) - 1);
    if (off === 0) matching++;
    if (off <= MATCH_DAYS) lastIndex = index;
    const sent = ledger.toFund.find((t) => t.at > at && t.at - at < 7 * DAY_MS && t.usd >= usd * 0.5) ?? null;
    if (sent && dayOf(sent.at) === addDays(day, 1)) sentNextDay++;
    return { paidAt: at, day, usd: cents(usd), interval: off <= MATCH_DAYS ? interval : null, sentToFund: sent ? { at: sent.at, usd: cents(sent.usd) } : null };
  });
  const { dueDay, ...interval } = intervalAt(lastIndex + 1);
  const last = payments[payments.length - 1];
  return {
    payments,
    paidInAllUsd: cents(sum(payments.map((p) => p.usd))),
    sentNextDay: { count: sentNextDay, of: payments.length },
    daysSinceLast: last ? Math.floor((dayStart(now) - msOfDay(last.day)) / DAY_MS) : null,
    next: {
      expectedDay: dueDay,
      basis: 'inferredFromPastPayments',
      interval,
      overdue: dueDay < dayOf(now),
      paymentsMatchingRule: matching,
      paymentsSeen: payments.length,
      rule: { ...RULE },
    },
  };
}
