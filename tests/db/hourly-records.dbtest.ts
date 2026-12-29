/** The statements of `spot_book_hourly` and `hip4_mid_hourly` on a real Postgres, in a session that is not in UTC. */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { Hip4MidHourlyRepository, type Hip4MidHour } from '../../src/repositories/prisma/hip4-mid-hourly.repository';
import { SpotBookHourlyRepository, type SpotBookHour } from '../../src/repositories/prisma/spot-book-hourly.repository';
import { disconnect } from './helpers';

const HOUR = 3_600_000;
const H0 = Date.UTC(2026, 11, 1, 0);
const books = new SpotBookHourlyRepository();
const mids = new Hip4MidHourlyRepository();

const book = (coin: string, hourMs: number, minutes: number, over: Partial<SpotBookHour> = {}): SpotBookHour => ({
  coin, hourMs, midPx: 0.0000001234, quoteUsd: 0.9998, spreadBp: 4.25, depthUsd: 1234.56, depthAtLeast: true, buyBp: null, sellBp: 7.5, sampledAt: hourMs + minutes * 60_000, ...over,
});
const mid = (outcomeId: number, hourMs: number, minutes: number, value: number): Hip4MidHour => ({ outcomeId, hourMs, mid: value, sampledAt: hourMs + minutes * 60_000 });

beforeEach(async () => {
  await prismaHistorical.spotBookHourly.deleteMany();
  await prismaHistorical.hip4MidHourly.deleteMany();
});
afterAll(disconnect);

it('keeps every figure of a book, and the last read of the hour', async () => {
  expect(await books.save([book('@107', H0, 5), book('PURR/USDC', H0, 5, { depthAtLeast: false, buyBp: 3 })])).toBe(2);
  expect(await books.save([book('@107', H0, 45, { spreadBp: 2 })])).toBe(1);
  expect(await books.save([book('@107', H0, 20, { spreadBp: 9 })])).toBe(0);
  const rows = await prismaHistorical.spotBookHourly.findMany({ orderBy: { coin: 'asc' } });
  expect(rows).toEqual([
    { coin: '@107', hourStart: new Date(H0), midPx: 0.0000001234, quoteUsd: 0.9998, spreadBp: 2, depthUsd: 1234.56, depthAtLeast: true, buyBp: null, sellBp: 7.5, sampledAt: new Date(H0 + 45 * 60_000) },
    { coin: 'PURR/USDC', hourStart: new Date(H0), midPx: 0.0000001234, quoteUsd: 0.9998, spreadBp: 4.25, depthUsd: 1234.56, depthAtLeast: false, buyBp: 3, sellBp: 7.5, sampledAt: new Date(H0 + 5 * 60_000) },
  ]);
});

it('keeps one mid an outcome and hour, the last read', async () => {
  expect(await mids.save([mid(61562, H0, 5, 0.42564), mid(61563, H0, 5, 1)])).toBe(2);
  expect(await mids.save([mid(61562, H0, 15, 0.43), mid(61562, H0 + HOUR, 5, 0.44)])).toBe(2);
  expect(await mids.save([mid(61562, H0, 10, 0.1)])).toBe(0);
  const rows = await prismaHistorical.hip4MidHourly.findMany({ orderBy: [{ outcomeId: 'asc' }, { hourStart: 'asc' }] });
  expect(rows.map((row) => [row.outcomeId, row.hourStart.getTime(), row.mid])).toEqual([[61562, H0, 0.43], [61562, H0 + HOUR, 0.44], [61563, H0, 1]]);
});

it('deletes only the hours before the one given', async () => {
  await books.save([book('a', H0, 5), book('a', H0 + HOUR, 5)]);
  await mids.save([mid(1, H0, 5, 0.2), mid(1, H0 + HOUR, 5, 0.3)]);
  expect(await books.deleteBefore(H0 + HOUR)).toBe(1);
  expect(await mids.deleteBefore(H0 + HOUR)).toBe(1);
  expect((await prismaHistorical.hip4MidHourly.findMany()).map((row) => row.mid)).toEqual([0.3]);
});
