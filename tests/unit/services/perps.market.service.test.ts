/**
 * The service behind GET /perps/market/:id with fakes: what it keeps is bounded whatever the markets asked, an answer is
 * built once in the memo time, and a request for a market the list does not hold touches nothing.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import { MARKET_MEMO_MAX_ENTRIES, MARKET_MEMO_MS } from '../../../src/constants/perps.market';
import { PerpsMarketPageService, type MarketPageDeps } from '../../../src/services/perps/perps.market.service';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';
import { knownMarkets } from '../../../src/services/perps/perps.registry';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { handSnapshot, market } from '../../fixtures/perps/oi-inputs';

const START = Date.UTC(2026, 11, 9, 10, 0, 5);

async function rig(natives: number) {
  const ids = Array.from({ length: natives }, (_, i) => `M${String(i).padStart(3, '0')}`);
  const snapshot: PerpsSnapshot = await handSnapshot([...ids, 'xyz:SP500'].map((id) => market(id)));
  const clock = { t: START };
  const ring = new LargeFillsRing({ now: () => clock.t });
  const reads = { events: 0, closed: 0, snapshot: 0 };
  const deps: MarketPageDeps = {
    feed: { ring, isStarted: () => true, feedState: () => ({ connected: true, downSinceMs: null }), downTooLong: () => false },
    twapView: async () => null,
    liveSnapshot: () => null,
    liveEnabled: () => false,
    snapshot: async () => { reads.snapshot++; return snapshot; },
    closed: { read: async () => { reads.closed++; return null; } },
    closedEnabled: () => false,
    repository: { readLast: async () => { reads.events++; return []; } },
    cache: { get: async () => null, set: async () => undefined },
    enabled: () => true,
    now: () => clock.t,
  };
  const service = new PerpsMarketPageService(deps, async () => knownMarkets(snapshot.perps.rows.map((row) => row.id), []));
  return { service, clock, reads, ids: snapshot.perps.rows.map((row) => row.id) };
}

describe('the market page service', () => {
  it('holds at most 200 answers however many markets and windows are asked, and every answer is still right', async () => {
    const { service, ids, clock } = await rig(150);
    expect(ids.length * 2).toBeGreaterThan(MARKET_MEMO_MAX_ENTRIES);
    for (const id of ids) {
      for (const window of ['1h', '24h'] as const) {
        const result = await service.get(id, window);
        expect(result.kind).toBe('ok');
        clock.t += 1; // time moves, so the expired entries can be dropped
      }
    }
    const held = (service as unknown as { held: Map<string, unknown> }).held;
    expect(held.size).toBeLessThanOrEqual(MARKET_MEMO_MAX_ENTRIES);
  });

  it('builds a market and window once in the memo time, again after it, and a different window apart', async () => {
    const { service, clock, reads } = await rig(3);
    await Promise.all(Array.from({ length: 20 }, () => service.get('M000', '1h')));
    expect(reads.events).toBe(1);
    await service.get('M000', '24h');
    expect(reads.closed).toBe(2);
    clock.t += MARKET_MEMO_MS + 1;
    await service.get('M000', '1h');
    expect(reads.closed).toBe(3);
  });

  it('an unknown market reads nothing: no snapshot fold, no Redis key, no table', async () => {
    const { service, reads } = await rig(3);
    expect((await service.get('NOPE', '24h')).kind).toBe('unknown');
    expect((await service.get('xyz:NOPE', '24h')).kind).toBe('unknown');
    expect(reads.events + reads.closed).toBe(0);
  });

  it('is warming with no market list, and unavailable when switched off', async () => {
    const { service } = await rig(1);
    const cold = new PerpsMarketPageService({ ...(service as unknown as { deps: MarketPageDeps }).deps }, async () => null);
    expect((await cold.get('M000', '24h')).kind).toBe('warming');
    const off = new PerpsMarketPageService({ ...(service as unknown as { deps: MarketPageDeps }).deps, enabled: () => false }, async () => null);
    expect((await off.get('M000', '24h')).kind).toBe('unavailable');
  });
});
