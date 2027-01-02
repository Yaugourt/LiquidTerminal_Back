/**
 * What turning the paid reads on does to the first half of the Funding tab: the history figures (averages, flips)
 * move from the sampled rate to the paid one, and their blocks leave `partial` (FUNDING_PAID_NOT_STORED). The loop
 * writes a fake table, the table is aggregated the way `readFundingDigest` does, and `buildFunding` reads it.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import {
  FUNDING_PAID_NATIVE_CALLS_PER_PASS,
  FUNDING_PAID_NATIVE_LOCK,
  FUNDING_PAID_NATIVE_SPACING_MS,
  FUNDING_PAID_SOURCE_HYPEDEXER,
} from '../../../src/constants/perps.funding-paid';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildFunding } from '../../../src/services/perps/perps.funding';
import { FundingPaidLoop, type PaidLoopDeps } from '../../../src/services/perps/perps.funding-paid.service';
import { latestPaidHour } from '../../../src/services/perps/perps.funding-paid';
import { FUNDING_AT, aggregateHours, digestOf, hourOf, type HourFigures } from '../../fixtures/perps/funding-inputs';
import { HOUR_MS, fakeTable, marketsSnapshot, paymentsBetween, type FakeRow } from '../../fixtures/perps/funding-paid-inputs';

const TO_HOUR = hourOf(FUNDING_AT);
const RATE = 0.00001;

/** 30 days of SAMPLED hours, none missing, for the markets: what the table holds before any paid read. */
function sampledTable(ids: string[]): Record<string, FakeRow> {
  const rows: Record<string, FakeRow> = {};
  for (const id of ids) {
    for (let hour = TO_HOUR - 30 * 24 * HOUR_MS; hour <= TO_HOUR; hour += HOUR_MS) {
      rows[`${id}|${hour}`] = { dex: '', oiUsd: 1_000, fundingSampled: RATE, fundingPaid: null, sampledAt: hour + 55 * 60_000, source: 'snapshot' };
    }
  }
  return rows;
}

/** `readFundingDigest` in memory: the digest of the markets of the fake table. */
function digestOfTable(table: ReturnType<typeof fakeTable>, ids: string[]) {
  const markets = ids.map((id) => {
    const hours: HourFigures[] = [];
    for (const [key, row] of table.rows) {
      if (!key.startsWith(`${id}|`)) continue;
      hours.push({ hourMs: Number(key.slice(key.lastIndexOf('|') + 1)), paid: row.fundingPaid, sampled: row.fundingSampled });
    }
    return aggregateHours(id, hours, TO_HOUR);
  });
  return digestOf(markets, FUNDING_AT - 20_000);
}

describe('turning the paid reads on', () => {
  it('moves the history figures from the sampled to the paid rate, and the blocks from partial to ok', async () => {
    const snapshot = await marketsSnapshot(3, 1);
    const ids = snapshot.perps.rows.map((row) => row.id);
    const table = fakeTable(sampledTable(ids));

    const before = buildFunding(snapshot, digestOfTable(table, ids), FUNDING_AT);
    expect(before.averages).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.FUNDING_PAID_NOT_STORED] });
    expect(before.averages.data!.windows['24h'].basis).toBe('sampled');
    expect(before.flips.reasons).toEqual([PERPS_REASON.FUNDING_PAID_NOT_STORED]);

    // One pass of the HypeDexer loop at the moment of the snapshot, over the same markets.
    const clock = { now: FUNDING_AT };
    const deps: PaidLoopDeps = {
      snapshots: { get: async () => snapshot },
      repository: table.repository,
      lock: async (_key, _ttl, run) => {
        await run();
        return true;
      },
      sleep: async (ms) => void (clock.now += ms),
      now: () => clock.now,
    };
    await new FundingPaidLoop(
      {
        name: 'hypedexer',
        lockKey: FUNDING_PAID_NATIVE_LOCK,
        source: FUNDING_PAID_SOURCE_HYPEDEXER,
        owns: (candidate) => candidate.tier === 'native',
        callsPerPass: FUNDING_PAID_NATIVE_CALLS_PER_PASS,
        spacingMs: FUNDING_PAID_NATIVE_SPACING_MS,
        // A paid rate that differs from the sampled one, so the figure moves.
        read: async (_candidate, window) => paymentsBetween('SYNTHETIC', window.startTime, window.endTime).map((p) => ({ ...p, fundingRate: '0.00002' })),
      },
      deps
    ).tick();

    const latest = latestPaidHour(FUNDING_AT);
    const paidRows = [...table.rows].filter(([, row]) => row.fundingPaid !== null);
    // The HypeDexer loop reads the three native markets; the HIP-3 one stays sampled until the other loop reads it.
    expect(paidRows).toHaveLength(3 * 6);
    // The rows the sampler wrote kept their sampled rate and open interest.
    expect(table.rows.get(`BTC|${latest}`)).toMatchObject({ fundingSampled: RATE, fundingPaid: 0.00002, oiUsd: 1_000, source: 'snapshot' });

    const after = buildFunding(snapshot, digestOfTable(table, ids), FUNDING_AT);
    expect(after.averages.reasons).not.toContain(PERPS_REASON.FUNDING_PAID_NOT_STORED);
    expect(after.averages.status).toBe('ok');
    expect(after.flips.status).toBe('ok');
    expect(after.flips.reasons).toEqual([]);
    // 6 of the last 24 hours are paid at 0.00002, the other 18 sampled at 0.00001: the figure is the mean, the basis mixed.
    const cell = after.averages.data!.rows.find((row) => row.id === 'BTC')!['24h'];
    expect(cell.basis).toBe('mixed');
    expect(cell.avg).toBeCloseTo((18 * RATE + 6 * 0.00002) / 24, 12);
    expect(before.averages.data!.rows.find((row) => row.id === 'BTC')!['24h'].avg).toBeCloseTo(RATE, 12);
    // The window is `paid` once every hour of it is.
    expect(after.averages.data!.windows['24h'].basis).toBe('mixed');
  });
});
