import { FUND_FILLS_MAX_PAGES, FUND_FILLS_PAGE_ROWS, HYPE_ASSISTANCE_FUND } from '../../constants/hype';
import { DAY_MS, HOUR_MS } from './hype.days';
import { fillTime } from './hype.fund';

const QUARTER_MS = 6 * HOUR_MS;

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

/** Does the free API hold a fill of the fund in [start, end]? */
const holdsAny = async (client: FreeFillsClient, start: number, end: number): Promise<boolean> => (await client.fillsByTime(HYPE_ASSISTANCE_FUND, start, end)).length > 0;

/**
 * The fills of the day that starts at `start`, a quarter at a time: 20 to 45 of weight each, where a page of 2,000 fills is 120
 * (a day had 1,157 fills at most in the 8 read on 2026-12-31).
 */
export async function readFundDay(client: FreeFillsClient, start: number): Promise<{ time: number }[]> {
  const fills: { time: number }[] = [];
  for (let from = start; from < start + DAY_MS; from += QUARTER_MS) fills.push(...(await readFreeFills(client, from, from + QUARTER_MS - 1)));
  return fills;
}

/**
 * Is a part of the day still held, or is it all over before the oldest fill the API holds? Its last quarter is asked first (a
 * small answer), all that is before it only when that quarter has no fill.
 */
export const dayInReach = async (client: FreeFillsClient, start: number): Promise<boolean> => {
  const lastQuarter = start + DAY_MS - QUARTER_MS;
  return (await holdsAny(client, lastQuarter, start + DAY_MS - 1)) || (await holdsAny(client, 0, lastQuarter - 1));
};

/**
 * Was the day starting at `start` still held whole? Asked AFTER the day was read: the API forgets the oldest fills first, so
 * a fill older than the day still there proves nothing of the day was lost. The quarter before is asked first, all that is
 * before it only when it has no fill.
 */
export const dayStillHeld = async (client: FreeFillsClient, start: number): Promise<boolean> =>
  (await holdsAny(client, start - QUARTER_MS, start - 1)) || (await holdsAny(client, 0, start - QUARTER_MS - 1));

export const lastMsOfDay = (start: number): number => start + DAY_MS - 1;
