import { FUND_FILLS_MAX_PAGES, FUND_FILLS_PAGE_ROWS, HYPE_ASSISTANCE_FUND } from '../../constants/hype';
import { DAY_MS, HOUR_MS } from './hype.days';
import { fillTime } from './hype.fund';

/** A page of fills from a time on, oldest first. */
type ReadPage<T> = (from: number) => Promise<T[]>;

/**
 * Every row from `start` on: each page starts at the last time of the one before, whose rows of that millisecond are read
 * again and replace the ones held. Nothing is lost at a boundary, nothing is counted twice, and a row the source itself
 * holds twice stays twice (it is for the reader to say so).
 */
export async function readAllPages<T>(start: number, pageRows: number, maxPages: number, read: ReadPage<T>, timeOf: (row: T) => number): Promise<T[]> {
  let rows: T[] = [];
  let from = start;
  for (let page = 0; page < maxPages; page++) {
    const got = await read(from);
    const boundary = from;
    rows = (page === 0 ? rows : rows.filter((row) => timeOf(row) !== boundary)).concat(got);
    if (got.length < pageRows) return rows;
    const last = got.reduce((latest, row) => Math.max(latest, timeOf(row)), from);
    if (last <= from) throw new Error('A full page of fills within one millisecond');
    from = last;
  }
  throw new Error(`More than ${maxPages} pages of fills`);
}

export interface FreeFillsClient {
  fillsByTime: (user: string, startTime: number, endTime: number) => Promise<{ time: number }[]>;
}

/** The fund's fills of [start, end] from the free API. */
export const readFreeFills = (client: FreeFillsClient, start: number, end: number): Promise<{ time: number }[]> =>
  readAllPages(start, FUND_FILLS_PAGE_ROWS, FUND_FILLS_MAX_PAGES, (from) => client.fillsByTime(HYPE_ASSISTANCE_FUND, from, end), (row) => fillTime(row.time));

/** The oldest fill of the fund the free API still holds; null when it holds none. */
export async function readHorizon(client: FreeFillsClient, now: number): Promise<number | null> {
  const rows = await client.fillsByTime(HYPE_ASSISTANCE_FUND, 0, now);
  return rows.length ? rows.reduce((oldest, row) => Math.min(oldest, row.time), Infinity) : null;
}

/**
 * Was the day starting at `start` still held whole? Asked AFTER the day was read: the API forgets the oldest fills first, so
 * a fill older than the day still there proves nothing of the day was lost. The 6 hours before are asked first (a small
 * answer), the oldest fill of all only when they hold none.
 */
export async function dayStillHeld(client: FreeFillsClient, start: number, now: number): Promise<boolean> {
  const before = await client.fillsByTime(HYPE_ASSISTANCE_FUND, start - 6 * HOUR_MS, start - 1);
  if (before.length > 0) return true;
  const horizon = await readHorizon(client, now);
  return horizon !== null && horizon < start;
}

export const lastMsOfDay = (start: number): number => start + DAY_MS - 1;
