import { FUND_DAYS_LOOKBACK } from '../../constants/hype';
import { addDays, dayOf, eachDay } from './hype.days';
import type { FundDaySource } from './hype.fund';

/* What the one-time history fill has left to read. Pure: the page says it, the fill follows it. */

export interface FundHistoryState {
  state: 'off' | 'running' | 'done';
  from: string;
}
interface StoredDay {
  day: string;
  complete: boolean;
  source: FundDaySource;
}

/**
 * The days the history fill still has to read, newest first: those before the first day the free API gave whole (it waits
 * for one, so it never pays for a day that is free), or too old for the daily job, without a whole row and not tried yet.
 */
export function historyDays(stored: readonly StoredDay[], from: string, now: number): string[] {
  const firstFree = stored.find((d) => d.complete && d.source === 'hyperliquid')?.day;
  if (firstFree === undefined) return [];
  const settled = new Set(stored.filter((d) => d.complete || d.source === 'hypedexer').map((d) => d.day));
  const tooOld = addDays(dayOf(now), -1 - FUND_DAYS_LOOKBACK);
  const last = firstFree > tooOld ? addDays(firstFree, -1) : tooOld;
  return from > last
    ? []
    : eachDay(from, last)
        .filter((day) => !settled.has(day))
        .reverse();
}

export function historyState(stored: readonly StoredDay[], enabled: boolean, from: string, now: number): FundHistoryState {
  if (!enabled) return { state: 'off', from };
  const waiting = !stored.some((d) => d.complete && d.source === 'hyperliquid');
  return { state: waiting || historyDays(stored, from, now).length > 0 ? 'running' : 'done', from };
}
