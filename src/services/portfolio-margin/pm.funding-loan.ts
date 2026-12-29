import {
  FUNDING_LOAN_BEHIND_HOURS,
  FUNDING_LOAN_CHUNK_HOURS,
  FUNDING_LOAN_COIN,
  FUNDING_LOAN_EVERY_MS,
  FUNDING_LOAN_FIRST_DAYS,
  FUNDING_LOAN_FROM,
  FUNDING_LOAN_KEEP_DAYS,
  FUNDING_LOAN_MIN_HOURS,
  FUNDING_LOAN_MIN_SAMPLES,
  FUNDING_LOAN_OFFSET_MS,
  FUNDING_LOAN_RATE_STALE_MS,
  FUNDING_LOAN_STALE_MS,
  FUNDING_LOAN_TOKEN,
  HOURS_A_YEAR,
} from '../../constants/pm.funding-loan';
import { PM_REASON } from '../../contracts/portfolio-margin/status';
import { FUNDING_LOAN_REASON, type FundingLoanDay, type PmFundingLoan } from '../../contracts/portfolio-margin/funding-loan';
import { NO_TRIES, type PaidTries } from '../../utils/paid-read-guard';
import { paymentWindowOf } from '../perps/perps.funding-fill';
import { latestPaidHour, type Payment, type TailWindow } from '../perps/perps.funding-paid';
import { DAY_MS, HOUR_MS } from '../perps/perps.history';
import { paidHourOf } from '../perps/perps.market-hourly';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { historyPoints, type PmHistoryRead } from './pm.history';

/* A HYPE short's funding against the USDC loan, pure: what to read next, what an answer adds, and the days. */

/** `rates[i]` is the hourly rate paid for the hour `firstHour + i` (null: no payment in the answer). An hour is named by its start, its payment made at its end. */
export interface FundingStore {
  firstHour: number;
  rates: (number | null)[];
  readAt: number | null;
  tries: PaidTries;
}

export function emptyFundingStore(now: number): FundingStore {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return { firstHour: Math.max(FUNDING_LOAN_FROM, today - (FUNDING_LOAN_FIRST_DAYS - 1) * DAY_MS), rates: [], readAt: null, tries: NO_TRIES };
}

const partOfDay = (ms: number): number => Math.floor((ms - FUNDING_LOAN_OFFSET_MS) / FUNDING_LOAN_EVERY_MS);

/** The next call to make, or null when none is due: the past chunk by chunk, then one call per part of the day. */
export function nextWindow(store: FundingStore, now: number): TailWindow | null {
  const firstHour = store.firstHour + store.rates.length * HOUR_MS;
  const latest = latestPaidHour(now);
  if (firstHour > latest) return null;
  const missing = (latest - firstHour) / HOUR_MS + 1;
  if (missing <= FUNDING_LOAN_BEHIND_HOURS && store.readAt !== null && partOfDay(store.readAt) === partOfDay(now)) return null;
  return paymentWindowOf({ firstHour, lastHour: Math.min(latest, firstHour + (FUNDING_LOAN_CHUNK_HOURS - 1) * HOUR_MS) });
}

/** The store with the payments of one call. The hours after the last payment stay to be read; an hour before it with none is null and never asked again. */
export function withPayments(store: FundingStore, payments: readonly Payment[], window: TailWindow, now: number): FundingStore {
  const byHour = new Map(payments.map((payment) => [paidHourOf(payment.time), Number(payment.fundingRate)]));
  const hours = [...byHour.keys()].filter((hour) => hour >= window.firstHour && hour <= window.lastHour);
  const rates = [...store.rates];
  if (hours.length > 0) for (let hour = window.firstHour; hour <= Math.max(...hours); hour += HOUR_MS) rates.push(byHour.get(hour) ?? null);
  const dropped = Math.max(0, Math.floor(rates.length / 24) - FUNDING_LOAN_KEEP_DAYS) * 24;
  return { ...store, firstHour: store.firstHour + dropped * HOUR_MS, rates: rates.slice(dropped), readAt: now };
}

const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
const rate = (value: number): number => Math.round(value * 1e6) / 1e6;

/** Every UTC day from the first hour asked to today, with a rate only where enough of the day was read. */
export function fundingLoanDays(store: FundingStore, loan: PmHistoryRead, now: number): FundingLoanDay[] {
  const samples = new Map<number, number[]>();
  for (const point of historyPoints(loan.rows)) {
    const day = Math.floor(point.t / DAY_MS) * DAY_MS;
    samples.set(day, [...(samples.get(day) ?? []), point.borrowRate]);
  }
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const days: FundingLoanDay[] = [];
  for (let day = store.firstHour; day <= today; day += DAY_MS) {
    const running = day === today;
    const from = (day - store.firstHour) / HOUR_MS;
    const paid = store.rates.slice(from, from + 24).filter((value) => value !== null);
    const read = samples.get(day) ?? [];
    days.push({
      day: new Date(day).toISOString().slice(0, 10),
      funding: paid.length >= (running ? 1 : FUNDING_LOAN_MIN_HOURS) ? rate(mean(paid) * HOURS_A_YEAR) : null,
      loan: read.length >= (running ? 1 : FUNDING_LOAN_MIN_SAMPLES) ? rate(mean(read)) : null,
      running,
    });
  }
  return days;
}

function fundingPart(store: FundingStore | null, now: number): Part {
  if (store === null) return missingPart(FUNDING_LOAN_REASON.OFF);
  if (store.readAt === null || store.rates.length === 0) return missingPart(FUNDING_LOAN_REASON.WAITING);
  const status = ageStatus(store.readAt, now, FUNDING_LOAN_STALE_MS);
  return { status, readAt: store.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [FUNDING_LOAN_REASON.STALE] : [] };
}

function loanPart(read: PmHistoryRead | null, now: number): Part {
  if (!read) return missingPart(PM_REASON.HISTORY_NO_READ);
  const status = ageStatus(read.readAt, now, FUNDING_LOAN_RATE_STALE_MS);
  return { status, readAt: read.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [PM_REASON.HISTORY_STALE] : [] };
}

/** The answer. `store` null: the switch is off. Without the funding, its reason is the one given: the loan is not asked for alone. */
export function buildFundingLoan(store: FundingStore | null, loan: PmHistoryRead | null, now: number): PmFundingLoan {
  const funding = fundingPart(store, now);
  const parts = funding.status === 'unavailable' ? [funding] : [funding, loanPart(loan, now)];
  return {
    coin: FUNDING_LOAN_COIN,
    token: FUNDING_LOAN_TOKEN.name,
    block: blockNeedingAll(parts, () => {
      const days = fundingLoanDays(required(store), required(loan), now);
      const closed = days.filter((day) => !day.running);
      const both = closed.filter((day): day is FundingLoanDay & { funding: number; loan: number } => day.funding !== null && day.loan !== null);
      return {
        days,
        summary: both.length === 0 ? null : { days: both.length, paid: both.filter((day) => day.funding >= day.loan).length, funding: rate(mean(both.map((day) => day.funding))), loan: rate(mean(both.map((day) => day.loan))) },
        daysMissing: closed.length - both.length,
      };
    }),
  };
}
