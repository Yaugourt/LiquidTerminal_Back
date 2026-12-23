/** The token registry and the holder checks, with fakes: no upstream call, no Redis. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_HOLDER_CHECK_EVERY_MS, SPOT_HOLDER_CHECK_RETRY_MS } from '../../../src/constants/spot';
import { spotHolderChecksSchema, spotRegistrySchema } from '../../../src/contracts/spot/copies';
import { holderCheckOf } from '../../../src/services/spot/section/spot.holder-check';
import { SpotHolderChecksService, type SpotHolderChecksDeps } from '../../../src/services/spot/section/spot.holder-checks.service';
import { spotTokenRecordOf } from '../../../src/services/spot/section/spot.registry';
import { SpotRegistryService } from '../../../src/services/spot/section/spot.registry.service';
import type { TokenDetailsSummary } from '../../../src/services/spot/tokenDetails.service';
import { model, NOW, registry, tokenId } from '../../fixtures/spot/market';

const details = (over: Partial<TokenDetailsSummary> = {}): TokenDetailsSummary =>
  ({ deployer: '0xABC', deployTime: '2026-02-01T10:00:00.123456789', deployGas: '500.0', maxSupply: '1000.0', ...over }) as TokenDetailsSummary;

describe('the token registry', () => {
  it('keeps what never changes of a token, the deployer in lowercase', () => {
    expect(spotTokenRecordOf(details())).toEqual({ deployer: '0xabc', deployedAt: Date.UTC(2026, 1, 1, 10), deployGas: 500, maxSupply: 1000 });
    expect(spotTokenRecordOf(details({ deployer: null, deployTime: null, deployGas: null }))).toEqual({ deployer: null, deployedAt: null, deployGas: null, maxSupply: 1000 });
  });

  const setup = (stored: string | null | undefined) => {
    const state = { stored, asked: [] as string[][], writes: 0, without: [] as string[] };
    const service = new SpotRegistryService({
      model: async () => model(),
      summaries: async (ids) => (state.asked.push(ids), new Map(ids.filter((id) => id === tokenId(1)).map((id) => [id, details()]))),
      withoutDetails: async () => state.without,
      store: { read: async () => state.stored, write: async (_key, value) => void ((state.stored = value), (state.writes += 1)) },
    });
    return { state, service };
  };

  it('asks the stored summaries only for the tokens it does not know, and writes only what it learns', async () => {
    const { state, service } = setup(null);
    await service.tick();
    expect(state.asked[0]).toHaveLength(8);
    expect(Object.keys(spotRegistrySchema.parse(JSON.parse(state.stored as string)).tokens)).toEqual([tokenId(1)]);

    await service.tick();
    expect(state.asked[1]).toHaveLength(7);
    expect(state.writes).toBe(1);
  });

  it('keeps the tokens Hyperliquid gives no details for, and drops one that gets a record', async () => {
    const { state, service } = setup(null);
    state.without = [tokenId(400), tokenId(1)];
    await service.tick();
    const held = () => spotRegistrySchema.parse(JSON.parse(state.stored as string));
    expect(held().withoutDetails).toEqual([tokenId(400)]);

    // The warmer's list losing it does not: the state is kept.
    state.without = [];
    await service.tick();
    expect(held().withoutDetails).toEqual([tokenId(400)]);
    expect(state.writes).toBe(1);
  });

  it('never writes over a registry it could not read', async () => {
    const { state, service } = setup(undefined);
    await service.tick();
    expect(state.asked).toEqual([]);
    expect(state.writes).toBe(0);
  });
});

const page = (rows: Array<[string, number]>, total = 100) => ({
  holders: rows.map(([address, amount]) => ({ address, amount }) as never),
  holdersCount: rows.length,
  totalBalance: total,
  lastUpdate: 1_700_000_000,
});

describe('a holder check', () => {
  it('keeps the share of the largest holder and the balance of the system address', () => {
    expect(holderCheckOf(page([['0xaa', 60], ['0x2000000000000000000000000000000000000001', 5]]), '0x2000000000000000000000000000000000000001', NOW)).toEqual({
      largestShare: 0.6,
      systemBalance: 5,
      holders: 2,
      listAt: 1_700_000_000_000,
      checkedAt: NOW,
    });
  });

  it('is nothing for an empty list', () => {
    expect(holderCheckOf(page([], 0), '0x20', NOW)).toBeNull();
  });
});

describe('the holder checks loop', () => {
  let now: number;
  let stored: string | null;
  let asked: string[];
  let fail: boolean;

  const deps = (): SpotHolderChecksDeps => ({
    model: async () => model(),
    registry: async () => registry(),
    holders: async (name) => {
      asked.push(name);
      if (fail) throw new Error('down');
      return page([['0xaa', 10]]) as never;
    },
    store: { read: async () => stored, write: async (_key, value) => void (stored = value) },
    lock: async (_key, _ttl, run) => (await run(), true),
    now: () => now,
  });

  beforeEach(() => {
    now = NOW;
    stored = null;
    asked = [];
    fail = false;
  });

  it('reads one list a tick, the most traded first, only for tokens whose cap now depends on it', async () => {
    const service = new SpotHolderChecksService(deps());
    for (let i = 0; i < 6; i++) await service.tick();
    // UBTC is bridged, NEWT is new, DUST has a placeholder supply, QUSD and HYPE and PURR need their list.
    expect(asked).toEqual(['HYPE', 'PURR', 'QUSD']);
    expect(Object.keys(spotHolderChecksSchema.parse(JSON.parse(stored as string)).tokens)).toEqual([tokenId(150), tokenId(1), tokenId(230)]);

    now += SPOT_HOLDER_CHECK_EVERY_MS;
    await service.tick();
    expect(asked).toEqual(['HYPE', 'PURR', 'QUSD', 'HYPE']);
  });

  it('leaves a list that fails for half an hour and goes on with the next token', async () => {
    fail = true;
    const service = new SpotHolderChecksService(deps());
    await service.tick();
    await service.tick();
    expect(asked).toEqual(['HYPE', 'PURR']);
    await service.tick();
    await service.tick();
    expect(asked).toEqual(['HYPE', 'PURR', 'QUSD']);

    now += SPOT_HOLDER_CHECK_RETRY_MS;
    fail = false;
    await service.tick();
    expect(asked.slice(3)).toEqual(['HYPE']);
  });
});
