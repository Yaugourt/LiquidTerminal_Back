import {
  FUNDING_LOAN_CHUNK_HOURS,
  FUNDING_LOAN_COIN,
  FUNDING_LOAN_FIRST_DAYS,
  FUNDING_LOAN_FROM,
  FUNDING_LOAN_KEEP_DAYS,
  FUNDING_LOAN_MIN_HOURS,
  FUNDING_LOAN_MIN_SAMPLES,
  FUNDING_LOAN_OFFSET_MS,
  FUNDING_LOAN_STALE_MS,
  FUNDING_LOAN_TOKEN,
  HOURS_A_YEAR,
} from '../../constants/pm.funding-loan';
import { PM_REASON } from '../../contracts/portfolio-margin/status';
import { FUNDING_LOAN_REASON, type FundingLoanDay, type PmFundingLoan } from '../../contracts/portfolio-margin/funding-loan';
import { NO_TRIES, type PaidTries } from '../../utils/paid-read-guard';
import { paymentWindowOf } from '../perps/perps.funding-fill';
import type { Payment, TailWindow } from '../perps/perps.funding-paid';
import { DAY_MS, HOUR_MS } from '../perps/perps.history';
import { paidHourOf } from '../perps/perps.market-hourly';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { historyPoints, type PmHistoryRead } from './pm.history';

/* A HYPE short's funding against the USDC loan, pure: what to read next, what a reading adds, and the days. Closed UTC days only. */

/** `rates[i]` is the hourly rate paid for the hour `firstHour + i` (null: no payment in the answer). An hour is named by its start, its payment made at its end. */
export interface FundingStore {
  firstHour: number;
  rates: (number | null)[];
  /** The last hour asked so far, and when. */
  askedTo: number | null;
  readAt: number | null;
  tries: PaidTries;
  /** The source holds no payment at all: the paid read is over for good, until the key is deleted. Absent from a store written before it. */
  stopped?: boolean;
  /** The loan's mean rate of each closed day, by the start of the day, and when the copy it comes from was read. */
  loan: { days: Record<string, number>; readAt: number | null };
}

const dayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

export function emptyFundingStore(now: number): FundingStore {
  const firstHour = Math.max(FUNDING_LOAN_FROM, dayStart(now) - FUNDING_LOAN_FIRST_DAYS * DAY_MS);
  return { firstHour, rates: [], askedTo: null, readAt: null, tries: NO_TRIES, loan: { days: {}, readAt: null } };
}

/**
 * The next call to make, or null when none is due: the past chunk by chunk, then one call a day for the day before. An answer
 * that stops short of what was asked leaves its end for another day, so a late source costs no second call.
 */
export function nextWindow(store: FundingStore, now: number): TailWindow | null {
  if (store.stopped) return null;
  const today = dayStart(now - FUNDING_LOAN_OFFSET_MS);
  const lastHour = today - HOUR_MS;
  const firstHour = store.firstHour + store.rates.length * HOUR_MS;
  if (firstHour > lastHour) return null;
  const short = store.askedTo !== null && firstHour <= store.askedTo;
  if (short && store.readAt !== null && dayStart(store.readAt - FUNDING_LOAN_OFFSET_MS) === today) return null;
  return paymentWindowOf({ firstHour, lastHour: Math.min(lastHour, firstHour + (FUNDING_LOAN_CHUNK_HOURS - 1) * HOUR_MS) });
}

/** Whether the hours of a window reach the last closed one: what it lacks may still come. */
const isNewest = (window: TailWindow, now: number): boolean => window.lastHour >= dayStart(now - FUNDING_LOAN_OFFSET_MS) - HOUR_MS;

/**
 * The store after an answer with no payment. A window of the past is done, its hours null, so the reading goes on with the
 * next one instead of asking for the same one for ever. The newest window waits for the next day, as an answer that stops
 * short does. When it too is empty and nothing was ever read, the source does not have this market: the read stops for good.
 */
export function withNoPayment(store: FundingStore, window: TailWindow, now: number): FundingStore {
  const read = { ...store, askedTo: window.lastHour, readAt: now };
  if (isNewest(window, now)) return store.rates.some((value) => value !== null) ? read : { ...read, stopped: true };
  const hours = Math.round((window.lastHour - window.firstHour) / HOUR_MS) + 1;
  return { ...read, rates: [...store.rates, ...Array<null>(hours).fill(null)] };
}

/** The store with the payments of one call. The hours after the last payment stay to be read; an hour before it with none is null and never asked again. */
export function withPayments(store: FundingStore, payments: readonly Payment[], window: TailWindow, now: number): FundingStore {
  const byHour = new Map(payments.map((payment) => [paidHourOf(payment.time), Number(payment.fundingRate)]));
  const hours = [...byHour.keys()].filter((hour) => hour >= window.firstHour && hour <= window.lastHour);
  const rates = [...store.rates];
  if (hours.length > 0) for (let hour = window.firstHour; hour <= Math.max(...hours); hour += HOUR_MS) rates.push(byHour.get(hour) ?? null);
  const dropped = Math.max(0, Math.floor(rates.length / 24) - FUNDING_LOAN_KEEP_DAYS) * 24;
  return { ...store, firstHour: store.firstHour + dropped * HOUR_MS, rates: rates.slice(dropped), askedTo: window.lastHour, readAt: now };
}

const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
const rate = (value: number): number => Math.round(value * 1e6) / 1e6;

/**
 * The store with the loan's rate of the days a copy of the reserve's history closes, when it is newer than the one last taken.
 * The copy lives minutes and only while the page is looked at: the days are kept here, and any later copy, which goes back
 * to the first sample, fills those missed.
 */
export function withLoan(store: FundingStore, copy: PmHistoryRead | null): FundingStore {
  if (!copy || (store.loan.readAt !== null && copy.readAt <= store.loan.readAt)) return store;
  const samples = new Map<number, number[]>();
  for (const point of historyPoints(copy.rows)) {
    const day = dayStart(point.t);
    if (day >= store.firstHour && day < dayStart(copy.readAt)) samples.set(day, [...(samples.get(day) ?? []), point.borrowRate]);
  }
  const days = Object.fromEntries(Object.entries(store.loan.days).filter(([day]) => Number(day) >= store.firstHour));
  for (const [day, rates] of samples) if (rates.length >= FUNDING_LOAN_MIN_SAMPLES) days[day] = rate(mean(rates));
  return { ...store, loan: { days, readAt: copy.readAt } };
}

/** Every UTC day from the first hour asked to the last, with a rate only where enough of the day was read. */
export function fundingLoanDays(store: FundingStore): FundingLoanDay[] {
  const days: FundingLoanDay[] = [];
  for (let day = store.firstHour; day <= (store.askedTo ?? 0); day += DAY_MS) {
    const from = (day - store.firstHour) / HOUR_MS;
    const paid = store.rates.slice(from, from + 24).filter((value) => value !== null);
    days.push({
      day: new Date(day).toISOString().slice(0, 10),
      funding: paid.length >= FUNDING_LOAN_MIN_HOURS ? rate(mean(paid) * HOURS_A_YEAR) : null,
      loan: store.loan.days[day] ?? null,
    });
  }
  return days;
}

function fundingPart(store: FundingStore | null, now: number): Part {
  if (store === null) return missingPart(FUNDING_LOAN_REASON.OFF);
  if (store.stopped) return missingPart(FUNDING_LOAN_REASON.NOT_COVERED);
  if (store.readAt === null || store.rates.every((value) => value === null)) return missingPart(FUNDING_LOAN_REASON.WAITING);
  const status = ageStatus(store.readAt, now, FUNDING_LOAN_STALE_MS);
  return { status, readAt: store.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [FUNDING_LOAN_REASON.STALE] : [] };
}

function loanPart(store: FundingStore | null, now: number): Part {
  const readAt = store?.loan.readAt ?? null;
  if (readAt === null) return missingPart(PM_REASON.HISTORY_NO_READ);
  const status = ageStatus(readAt, now, FUNDING_LOAN_STALE_MS);
  return { status, readAt, source: ['hypedexer'], reasons: status === 'stale' ? [PM_REASON.HISTORY_STALE] : [] };
}

/** The answer. `store` null: the switch is off. Without the funding, its reason is the one given: the loan is not asked for alone. */
export function buildFundingLoan(store: FundingStore | null, now: number): PmFundingLoan {
  const funding = fundingPart(store, now);
  const parts = funding.status === 'unavailable' ? [funding] : [funding, loanPart(store, now)];
  return {
    coin: FUNDING_LOAN_COIN,
    token: FUNDING_LOAN_TOKEN.name,
    block: blockNeedingAll(parts, () => {
      const days = fundingLoanDays(required(store));
      const both = days.filter((day): day is FundingLoanDay & { funding: number; loan: number } => day.funding !== null && day.loan !== null);
      return {
        days,
        summary: both.length === 0 ? null : { days: both.length, paid: both.filter((day) => day.funding >= day.loan).length, funding: rate(mean(both.map((day) => day.funding))), loan: rate(mean(both.map((day) => day.loan))) },
        daysMissing: days.length - both.length,
      };
    }),
  };
}
