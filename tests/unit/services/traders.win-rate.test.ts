/** Win rate against result, from the rows of the data indexer's volume list recorded on 7 Dec 2026. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockRedis = { get: jest.fn(), ttl: jest.fn() };
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: jest.fn(), set: jest.fn(), subscribe: jest.fn(async () => undefined), getClient: () => mockRedis } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { TRADERS_REASON } from '../../../src/contracts/traders/status';
import { tradersWinRateSchema } from '../../../src/contracts/traders/win-rate';
import { buildTradersWinRate, listedTraders } from '../../../src/services/traders/traders.win-rate';
import { readTopLists, TradersWinRateService, type TradersWinRateDeps } from '../../../src/services/traders/traders.win-rate.service';

const NOW = Date.UTC(2026, 11, 29, 12);
interface Row {
  user: string;
  tradeCount: number;
  totalVolume: number;
  winRate: number;
  totalPnl: number;
}
const recorded = JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps/positioning-top-traders-2026-12-07.json'), 'utf8')) as { volume: Row[] | { data: Row[] } };
const rows = Array.isArray(recorded.volume) ? recorded.volume : recorded.volume.data;
const read = { traders: listedTraders([{ data: rows }]), readAt: NOW - 30_000 };
const vaults = { addresses: new Set([rows[1].user.toLowerCase()]), readAt: NOW };

describe('the answer', () => {
  const { block } = tradersWinRateSchema.strict().parse(buildTradersWinRate({ read, vaults, now: NOW }));
  const data = block.data!;

  it('is the one another count gives on the recorded rows', () => {
    const enough = rows.filter((row) => row.tradeCount >= 10);
    const often = enough.filter((row) => row.winRate > 0.5);
    expect([data.listed, data.traders.length, data.tooFewTrades]).toEqual([50, enough.length, 50 - enough.length]);
    expect(data.often).toMatchObject({ traders: often.length, gained: often.filter((row) => row.totalPnl > 0).length });
    expect([data.often.traders, data.often.gained, data.others.traders, data.others.gained]).toEqual([31, 18, 7, 3]);
  });
  it('is dated by the lists, and marks a vault', () => {
    expect(block).toMatchObject({ status: 'ok', readAt: NOW - 30_000, source: ['hypedexer', 'hyperliquid'] });
    expect(data.traders.filter((trader) => trader.vault).map((trader) => trader.address)).toEqual(rows[1].tradeCount >= 10 ? [rows[1].user.toLowerCase()] : []);
  });
  it('never takes a missing vault list for "not a vault"', () => {
    const without = buildTradersWinRate({ read, vaults: null, now: NOW }).block;
    expect(without).toMatchObject({ status: 'partial', reasons: [TRADERS_REASON.VAULTS_NO_COPY] });
    expect(new Set(without.data!.traders.map((trader) => trader.vault))).toEqual(new Set([null]));
  });
  it('gives a win rate whose wins are whole trades on every recorded row', () => {
    for (const row of rows) expect(Math.abs(row.winRate * row.tradeCount - Math.round(row.winRate * row.tradeCount))).toBeLessThan(1e-6 * Math.max(1, row.tradeCount));
  });
});

it('an address of both lists is one dot; a row without a figure is left out', () => {
  const row = { user: '0xAB', tradeCount: 12, totalVolume: 5, winRate: 0.5, totalPnl: 1 };
  expect(listedTraders([{ data: [row] }, { data: [{ ...row, user: '0xab' }, { ...row, user: '0xcd', winRate: null }, { ...row, user: '0xef', winRate: 1.2 }] }, null, {}])).toEqual([{ address: '0xab', winRate: 0.5, result: 1, volume: 5, trades: 12 }]);
});

describe('the copies of the poller', () => {
  it('are read as they are, dated by what is left of their 90 seconds', async () => {
    mockRedis.get.mockImplementation(async (key: string) => (key === 'toptraders:volume' || key === 'toptraders:trades' ? JSON.stringify({ data: rows }) : null));
    mockRedis.ttl.mockImplementation(async (key: string) => (key === 'toptraders:volume' ? 80 : 45));
    expect(await readTopLists(NOW)).toMatchObject({ readAt: NOW - 45_000, traders: { length: 50 } });
  });
  it('are not asked for when one is gone', async () => {
    mockRedis.get.mockImplementation(async (key: string) => (key === 'toptraders:volume' ? JSON.stringify({ data: rows }) : null));
    expect(await readTopLists(NOW)).toBeNull();
  });
});

describe('the service', () => {
  const service = (over: Partial<TradersWinRateDeps> = {}) => {
    const clock = { now: NOW };
    const deps: TradersWinRateDeps = { lists: async () => read, vaults: async () => vaults, enabled: () => true, now: () => clock.now, ...over };
    return { clock, service: new TradersWinRateService(deps) };
  };
  it('keeps the last read when the poller stops, and says it is old', async () => {
    const lists = jest.fn<Promise<typeof read | null>, []>().mockResolvedValueOnce(read).mockResolvedValue(null);
    const { clock, service: made } = service({ lists });
    await made.get();
    clock.now += 10 * 60_000;
    const { block } = tradersWinRateSchema.parse(JSON.parse((await made.get())!.json).data);
    expect(block).toMatchObject({ status: 'stale', readAt: NOW - 30_000, reasons: [TRADERS_REASON.TOP_LISTS_STALE] });
  });
  it('has nothing to say before the first read, nor switched off', async () => {
    expect(await service({ lists: async () => Promise.reject(new Error('Redis is away')) }).service.get()).toBeNull();
    expect(await service({ enabled: () => false }).service.get()).toBeNull();
  });
});
