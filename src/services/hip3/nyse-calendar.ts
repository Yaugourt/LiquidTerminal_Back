/*
 * New York's clock and the days its stock market is shut, pure.
 *
 * Holidays and early closes (1:00 p.m.) from the exchange's own calendar, ICE press release "NYSE Group Announces
 * 2026, 2027 and 2028 Holiday and Early Closings Calendar". Past the last listed year nothing is computed: add the
 * next calendar when it is published.
 */

const HOUR_MS = 3_600_000;

export const NYSE_CALENDAR_FIRST = '2026-01-01';
export const NYSE_CALENDAR_LAST = '2028-12-31';

const HOLIDAYS: ReadonlySet<string> = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25',
]);
const EARLY_CLOSES: ReadonlySet<string> = new Set(['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24']);

export type NyDayKind = 'trading' | 'early' | 'weekend' | 'holiday';

const clock = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });

/** The New York date and hour (0 to 23) of an instant, daylight saving time included. */
export function nyTime(ms: number): { date: string; hour: number } {
  const parts = Object.fromEntries(clock.formatToParts(ms).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** The date `days` after `date` (both `YYYY-MM-DD`). */
export const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * 24 * HOUR_MS).toISOString().slice(0, 10);

/** The instant New York's `date` begins: 04:00 UTC in summer time, 05:00 otherwise. */
export function nyMidnight(date: string): number {
  const summer = Date.parse(`${date}T04:00:00Z`);
  return nyTime(summer).date === date ? summer : summer + HOUR_MS;
}

export function nyDayKind(date: string): NyDayKind {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) return 'weekend';
  if (HOLIDAYS.has(date)) return 'holiday';
  return EARLY_CLOSES.has(date) ? 'early' : 'trading';
}

/**
 * Whether the hourly candle opening at `ms` is outside the regular session (9:30 to 16:00, to 13:00 on an early close).
 * An hour cannot be cut at 9:30: the 9:00 hour counts whole as open, so what is counted as closed is never too much.
 */
export function nyClosedHour(ms: number): boolean {
  const { date, hour } = nyTime(ms);
  const kind = nyDayKind(date);
  if (kind === 'weekend' || kind === 'holiday') return true;
  return hour < 9 || hour >= (kind === 'early' ? 13 : 16);
}
