/**
 * No window of raw_liquidations ever counts a row dated in the future: the
 * provider has sent rows dated in 2139 and 2252, and a bare `time >= since`
 * kept them in every window. Real-Postgres coverage of the same rule:
 * tests/db/liquidation-window.dbtest.ts.
 */
const mockQueryRaw = jest.fn();

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: { db: 'core' } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({
  prismaHistorical: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));

import { Prisma } from '../../../prisma-historical/generated/client';
import { liquidationEvents, liquidationWindow } from '../../../src/repositories/prisma/liquidation-events.sql';
import { PrismaHistoricalLiquidationRepository } from '../../../src/repositories/prisma/prisma.historical.repository';

const SINCE = new Date('2026-12-06T10:00:00Z');
const NOW = new Date('2026-12-06T11:00:00Z');

/** The statement a tagged-template call sent, with its bound values. */
function statementOf(call: unknown[]): { sql: string; values: unknown[] } {
  const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
  const statement = Prisma.sql(strings, ...values);
  return { sql: statement.text, values: statement.values };
}

/** Both bounds of the window are in the statement, the upper one being "now". */
function expectClosedWindow(call: unknown[]): void {
  const { sql, values } = statementOf(call);
  const window = sql.match(/time >= \$(\d+)::timestamptz AND time <= \$(\d+)::timestamptz/);
  expect(window).not.toBeNull();
  const upper = Date.parse(values[Number(window?.[2]) - 1] as string);
  expect(upper).toBeGreaterThanOrEqual(Date.now() - 60_000);
  expect(upper).toBeLessThanOrEqual(Date.now());
}

describe('liquidationWindow', () => {
  it('binds the lower bound and now, in that order', () => {
    const { sql, values } = { sql: liquidationWindow(SINCE, NOW).text, values: liquidationWindow(SINCE, NOW).values };
    // ISO text cast in SQL, never a bare Date: see instant().
    expect(sql).toBe('time >= $1::timestamptz AND time <= $2::timestamptz');
    expect(values).toEqual([SINCE.toISOString(), NOW.toISOString()]);
  });

  it('defaults the upper bound to the current time', () => {
    const before = Date.now();
    const [, upper] = liquidationWindow(SINCE).values as string[];
    expect(Date.parse(upper)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(upper)).toBeLessThanOrEqual(Date.now());
  });
});

describe('liquidationEvents', () => {
  it('reads raw_liquidations through the closed window, with the coin filter after it', () => {
    const statement = liquidationEvents(SINCE, Prisma.sql`AND coin = ${'ZEC'}`, NOW);
    expect(statement.text).toContain('FROM raw_liquidations');
    expect(statement.text).toMatch(/WHERE time >= \$1::timestamptz AND time <= \$2::timestamptz AND \(liq_dir IS NOT NULL/);
    expect(statement.values).toEqual([SINCE.toISOString(), NOW.toISOString(), 'ZEC']);
  });
});

describe('PrismaHistoricalLiquidationRepository: every windowed read leaves out the future', () => {
  const repo = new PrismaHistoricalLiquidationRepository();

  beforeEach(() => {
    mockQueryRaw.mockReset();
    mockQueryRaw.mockResolvedValue([]);
  });

  it('getStats', async () => {
    await repo.getStats(SINCE);
    expectClosedWindow(mockQueryRaw.mock.calls[0]);
  });

  it('getStats for one coin', async () => {
    await repo.getStats(SINCE, 'ZEC');
    expectClosedWindow(mockQueryRaw.mock.calls[0]);
  });

  it('getStatsForPeriods', async () => {
    await repo.getStatsForPeriods([{ key: '1h', since: SINCE }]);
    expectClosedWindow(mockQueryRaw.mock.calls[0]);
  });

  it('getChart', async () => {
    await repo.getChart(SINCE, 15);
    expectClosedWindow(mockQueryRaw.mock.calls[0]);
  });

  it('getChartForPeriods', async () => {
    await repo.getChartForPeriods([{ key: '1h', since: SINCE, bucketSizeMinutes: 5 }]);
    expectClosedWindow(mockQueryRaw.mock.calls[0]);
  });

  it('getTopEvents', async () => {
    await repo.getTopEvents(SINCE, 0, 10);
    expectClosedWindow(mockQueryRaw.mock.calls[0]);
  });
});
