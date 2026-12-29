/** The two reads of the hourly record on a real Postgres: full days, hours of the day, empty books, the largest moves. */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { Hip4MidHourlyRepository, type Hip4MidHour } from '../../src/repositories/prisma/hip4-mid-hourly.repository';
import { SpotBookHourlyRepository, type SpotBookHour } from '../../src/repositories/prisma/spot-book-hourly.repository';
import { disconnect } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const D0 = Date.UTC(2026, 11, 1);
const books = new SpotBookHourlyRepository();
const mids = new Hip4MidHourlyRepository();

const book = (coin: string, hourMs: number, cost: number | null): SpotBookHour => ({
  coin, hourMs, midPx: 1, quoteUsd: 1, spreadBp: 1, depthUsd: 1, depthAtLeast: false, buyBp: cost === null ? null : cost - 1, sellBp: cost === null ? 9 : cost + 1, sampledAt: hourMs + 60_000,
});
const mid = (outcomeId: number, hourMs: number, value: number): Hip4MidHour => ({ outcomeId, hourMs, mid: value, sampledAt: hourMs + 60_000 });

beforeEach(async () => {
  await prismaHistorical.spotBookHourly.deleteMany();
  await prismaHistorical.hip4MidHourly.deleteMany();
});
afterAll(disconnect);

it('gives the quartiles of each hour over the full closed days only', async () => {
  const rows: SpotBookHour[] = [];
  // Three full days costing 2, 4 and 6 at every hour; hour 5 of the third cannot be filled on one side.
  [2, 4, 6].forEach((cost, day) => {
    for (let hour = 0; hour < 24; hour++) rows.push(book('@1', D0 + day * DAY + hour * HOUR, day === 2 && hour === 5 ? null : cost + (hour === 0 ? 10 : 0)));
  });
  // A day of 19 hours, and the day still running: neither counts.
  for (let hour = 0; hour < 19; hour++) rows.push(book('@1', D0 + 3 * DAY + hour * HOUR, 100));
  for (let hour = 0; hour < 22; hour++) rows.push(book('@1', D0 + 4 * DAY + hour * HOUR, 100));
  rows.push(book('@2', D0, 3), book('@3', D0, 3));
  await books.save(rows);

  const read = await books.readHoursOfDay(['@1', '@2', 'none'], D0, D0 + 4 * DAY, 20);
  expect(read.map((pair) => [pair.coin, pair.days, pair.hours.length])).toEqual([['@1', 3, 24], ['@2', 0, 0]]);
  expect(read[0]).toMatchObject({ sinceMs: D0, lastAt: D0 + 4 * DAY + 21 * HOUR + 60_000 });
  expect(read[0].hours[0]).toEqual({ hour: 0, costs: 3, leftOut: 0, q1: 13, median: 14, q3: 15 });
  expect(read[0].hours[5]).toEqual({ hour: 5, costs: 2, leftOut: 1, q1: 2.5, median: 3, q3: 3.5 });
  expect(read[0].hours[23]).toEqual({ hour: 23, costs: 3, leftOut: 0, q1: 3, median: 4, q3: 5 });
  // The window starts where asked.
  expect((await books.readHoursOfDay(['@1'], D0 + DAY, D0 + 4 * DAY, 20))[0].days).toBe(2);
});

it('gives the largest moves of the outcomes asked, without the empty books', async () => {
  const at = (hour: number) => D0 + hour * HOUR;
  await mids.save([
    mid(1, at(0), 0.2), mid(1, at(5), 0.9), mid(1, at(24), 0.6),
    mid(2, at(0), 0.8), mid(2, at(23), 0.1),
    // 0.5 is an empty book: the move of this one is from 0.3 to 0.31.
    mid(3, at(0), 0.5), mid(3, at(1), 0.3), mid(3, at(23), 0.31), mid(3, at(24), 0.5),
    // Listed too late, and no longer quoted: neither is compared.
    mid(4, at(10), 0.1), mid(4, at(24), 0.9),
    mid(5, at(0), 0.1), mid(5, at(12), 0.9),
    // Not asked.
    mid(6, at(0), 0.01), mid(6, at(24), 0.99),
    // Before the window.
    mid(1, at(-1), 0.01),
  ]);
  const query = { outcomeIds: [1, 2, 3, 4, 5], fromMs: at(0), toMs: at(24), startByMs: at(3), seenSinceMs: at(23), limit: 2 };
  expect(await mids.readMovers(query)).toEqual({
    compared: 3,
    movers: [
      { outcomeId: 2, first: 0.8, last: 0.1, points: [[at(0), 0.8], [at(23), 0.1]] },
      { outcomeId: 1, first: 0.2, last: 0.6, points: [[at(0), 0.2], [at(5), 0.9], [at(24), 0.6]] },
    ],
  });
  expect((await mids.readMovers({ ...query, limit: 6 })).movers.map((mover) => mover.outcomeId)).toEqual([2, 1, 3]);
  expect(await mids.readMovers({ ...query, outcomeIds: [99] })).toEqual({ compared: 0, movers: [] });
  expect(await mids.readSpan()).toEqual({ sinceMs: at(-1), lastAt: at(24) + 60_000 });
});

it('answers on empty tables', async () => {
  expect(await books.readHoursOfDay(['@1'], D0, D0 + DAY, 20)).toEqual([]);
  expect(await mids.readSpan()).toEqual({ sinceMs: null, lastAt: null });
});
