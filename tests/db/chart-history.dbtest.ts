/** The tables of the history kept for the charts to come, on a real Postgres: written once, corrected where they may be, cleaned. */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { hypeHolderDays, hypeSupplyDays, validatorQueueDays, vaultTotalDays, type DayTable } from '../../src/repositories/prisma/daily-records.repository';
import { GossipAuctionRepository } from '../../src/repositories/prisma/gossip-auction.repository';
import { ProjectTvlDayRepository } from '../../src/repositories/prisma/project-tvl-day.repository';
import { StableFlowHourlyRepository, type StableFlowHour } from '../../src/repositories/prisma/stable-flow-hourly.repository';
import { disconnect, q, x } from './helpers';

const HOUR = 3_600_000;
const H0 = Date.UTC(2026, 11, 1, 0);
const readAt = H0 + 5 * 60_000;

beforeEach(() => x('TRUNCATE hype_supply_day, hype_holder_day, validator_queue_day, vault_total_day, project_tvl_day, stable_flow_hourly, gossip_auction'));
afterAll(disconnect);

const supply = {
  maxHype: 1_000_000_000, totalHype: 998_497_996.57, circulatingHype: 300_377_084.03, emissionsReserveHype: 408_718_360.45, nonCirculatingAddressHype: 238_786_180.26,
  assistanceFundHype: 50_614_694.99, burnedHype: 1_676.85, otherNonCirculatingHype: 0, evmHype: 54_352_180.84, readAt,
};

/** The same four promises for each table of one row a day. */
async function keepsOneRowADay<Row extends { day: string }>(table: DayTable<Row>, name: string, row: Omit<Row, 'day'>, other: Partial<Row>): Promise<void> {
  const of = (day: string, over: Partial<Row> = {}): Row => ({ ...row, ...over, day }) as Row;
  expect(await table.has('2026-12-01')).toBe(false);
  expect(await table.save(of('2026-12-01'))).toBe(true);
  expect(await table.save(of('2026-12-01', other))).toBe(false);
  expect(await table.save(of('2026-12-02'))).toBe(true);
  expect([await table.has('2026-12-01'), await table.has('2026-12-03')]).toEqual([true, false]);
  expect(await table.deleteBefore('2026-12-02')).toBe(1);
  expect(await q(`SELECT day::text FROM ${name}`)).toEqual([{ day: '2026-12-02' }]);
}

it('keeps one row a day, the first, in each daily table', async () => {
  await keepsOneRowADay(hypeSupplyDays, 'hype_supply_day', supply, { circulatingHype: 1 });
  await keepsOneRowADay(hypeHolderDays, 'hype_holder_day', { holders: 190_000, listAt: readAt }, { holders: 1 });
  await keepsOneRowADay(validatorQueueDays, 'validator_queue_day', { queuedHype: 1_234_567.12345678, withdrawals: 697, addresses: 600, next24hHype: 0, readAt }, { withdrawals: 1 });
  await keepsOneRowADay(vaultTotalDays, 'vault_total_day', { userVaultsUsd: 172_000_000.12, openUserVaults: 3_005, hlpUsd: 390_000_000.5, readAt }, { hlpUsd: 1 });
});

it('gives back the figures as they were written', async () => {
  await hypeSupplyDays.save({ day: '2026-12-01', ...supply });
  const { day, readAt: at, ...figures } = await prismaHistorical.hypeSupplyDay.findFirstOrThrow();
  expect([day, at]).toEqual([new Date(H0), new Date(readAt)]);
  expect(Object.fromEntries(Object.entries(figures).map(([key, value]) => [key, Number(value)]))).toEqual({ ...supply, readAt: undefined });
});

it('writes a project again only where the index changed a day', async () => {
  const repository = new ProjectTvlDayRepository();
  const days = [{ day: '2026-12-01', tvlUsd: 682_294_389.25 }, { day: '2026-12-02', tvlUsd: 0 }];
  expect(await repository.save('kinetiq', [], readAt)).toBe(0);
  expect(await repository.save('kinetiq', days, readAt)).toBe(2);
  expect(await repository.save('hyperlend', days, readAt)).toBe(2);
  expect(await repository.save('kinetiq', days, readAt + HOUR)).toBe(0);
  expect(await repository.save('kinetiq', [days[0], { day: '2026-12-02', tvlUsd: 12.5 }, { day: '2026-12-03', tvlUsd: 13 }], readAt + HOUR)).toBe(2);
  expect(await q(`SELECT day::text, tvl_usd, read_at FROM project_tvl_day WHERE slug = 'kinetiq' ORDER BY day`)).toEqual([
    { day: '2026-12-01', tvl_usd: 682_294_389.25, read_at: new Date(readAt) },
    { day: '2026-12-02', tvl_usd: 12.5, read_at: new Date(readAt + HOUR) },
    { day: '2026-12-03', tvl_usd: 13, read_at: new Date(readAt + HOUR) },
  ]);
  expect(await repository.deleteBefore('2026-12-02')).toBe(2);
});

it('gives the best day of each project, its values on the days asked for, and the days of one project', async () => {
  const repository = new ProjectTvlDayRepository(prismaHistorical);
  expect(await repository.readSpans(() => [])).toBeNull();
  await repository.save('kinetiq', [{ day: '2026-12-01', tvlUsd: 5 }, { day: '2026-12-02', tvlUsd: 9.5 }, { day: '2026-12-03', tvlUsd: 9.5 }, { day: '2026-12-04', tvlUsd: 7 }], readAt);
  await repository.save('stopped', [{ day: '2026-12-01', tvlUsd: 3 }], readAt);
  const asked: string[] = [];
  const read = await repository.readSpans((last) => (asked.push(last), ['2026-12-01', '2026-12-04', '2026-12-09']), { timeoutMs: 2_000 });
  expect(asked).toEqual(['2026-12-04']);
  expect(read).toEqual({
    last: '2026-12-04',
    // A tie is the latest day.
    spans: [
      { slug: 'kinetiq', firstDay: '2026-12-01', lastDay: '2026-12-04', peakUsd: 9.5, peakDay: '2026-12-03' },
      { slug: 'stopped', firstDay: '2026-12-01', lastDay: '2026-12-01', peakUsd: 3, peakDay: '2026-12-01' },
    ],
    points: [
      { slug: 'kinetiq', day: '2026-12-01', tvlUsd: 5 },
      { slug: 'kinetiq', day: '2026-12-04', tvlUsd: 7 },
      { slug: 'stopped', day: '2026-12-01', tvlUsd: 3 },
    ],
  });
  expect(await repository.readDays('kinetiq', { timeoutMs: 2_000 })).toHaveLength(4);
  expect(await repository.readDays('nobody')).toEqual([]);
});

it('keeps the first reading of a whole hour of flows', async () => {
  const repository = new StableFlowHourlyRepository();
  const hour = (hourMs: number, over: Partial<StableFlowHour> = {}): StableFlowHour => ({ hourMs, inUsd: 1_234.56, inCredits: 3, inAccounts: 2, linkedUsd: 0, linkedCredits: 0, outUsd: 99.5, outSends: 1, readAt, ...over });
  expect(await repository.save([hour(H0), hour(H0 + HOUR)])).toBe(2);
  expect(await repository.save([hour(H0, { inUsd: 9 }), hour(H0 + 2 * HOUR)])).toBe(1);
  expect(await repository.deleteBefore(H0 + HOUR)).toBe(1);
  const rows = await prismaHistorical.stableFlowHourly.findMany({ orderBy: { hourStart: 'asc' } });
  expect(rows.map((row) => row.hourStart.getTime())).toEqual([H0 + HOUR, H0 + 2 * HOUR]);
  expect(rows[0]).toMatchObject({ inUsd: 1_234.56, inCredits: 3, inAccounts: 2, outUsd: 99.5, outSends: 1 });
});

it('keeps one row an auction, an unsold one without a price', async () => {
  const repository = new GossipAuctionRepository();
  const auction = (slot: number, startMs: number, priceHype: number | null) => ({ slot, startMs, priceHype, readAt });
  expect(await repository.save([auction(0, H0, 1.59194316), auction(2, H0, null)])).toBe(2);
  expect(await repository.save([auction(0, H0, 3), auction(0, H0 + 180_000, 1.6)])).toBe(1);
  const rows = await prismaHistorical.gossipAuction.findMany({ orderBy: [{ startAt: 'asc' }, { slot: 'asc' }] });
  expect(rows.map(({ slot, priceHype }) => [slot, priceHype])).toEqual([[0, 1.59194316], [2, null], [0, 1.6]]);
  expect(await repository.deleteBefore(H0 + 1)).toBe(2);
});

it('adds up the auctions of each UTC day and slot, the days asked only', async () => {
  const repository = new GossipAuctionRepository();
  const auction = (slot: number, startMs: number, priceHype: number | null, at = readAt) => ({ slot, startMs, priceHype, readAt: at });
  const lastOfDay = H0 + 24 * HOUR - 180_000;
  await repository.save([auction(0, H0 - 1, 9), auction(0, H0, 1.5), auction(0, lastOfDay, 2.25, readAt + HOUR), auction(1, H0, null), auction(0, H0 + 24 * HOUR, 4), auction(0, H0 + 48 * HOUR, 7)]);
  expect(await repository.readDays(H0, H0 + 48 * HOUR, { timeoutMs: 5_000 })).toEqual([
    { day: '2026-12-01', slot: 0, read: 2, sold: 2, hype: 3.75, readAt: readAt + HOUR },
    { day: '2026-12-01', slot: 1, read: 1, sold: 0, hype: 0, readAt },
    { day: '2026-12-02', slot: 0, read: 1, sold: 1, hype: 4, readAt },
  ]);
});
