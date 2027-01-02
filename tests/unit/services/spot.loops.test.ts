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
import type { AuctionInfo } from '../../../src/types/auction.types';
import { model, NOW, registry, tokenId } from '../../fixtures/spot/market';

const details = (over: Partial<TokenDetailsSummary> = {}): TokenDetailsSummary =>
  ({ deployer: '0xABC', deployTime: '2026-02-01T10:00:00.123456789', deployGas: '500.0', maxSupply: '1000.0', ...over }) as TokenDetailsSummary;

describe('the token registry', () => {
  it('keeps what never changes of a token, the deployer in lowercase', () => {
    expect(spotTokenRecordOf(details())).toEqual({ source: 'details', deployer: '0xabc', deployedAt: Date.UTC(2026, 1, 1, 10), deployGas: 500, maxSupply: 1000 });
    expect(spotTokenRecordOf(details({ deployer: null, deployTime: null, deployGas: null }))).toEqual({ source: 'details', deployer: null, deployedAt: null, deployGas: null, maxSupply: 1000 });
  });

  const setup = (stored: string | null | undefined) => {
    const state = { stored, asked: [] as string[][], writes: 0, without: [] as string[], failed: [] as string[], sales: null as AuctionInfo[] | null | Error, salesReads: 0, detailed: [tokenId(1)] };
    const service = new SpotRegistryService({
      model: async () => model(),
      summaries: async (ids) => (state.asked.push(ids), new Map(ids.filter((id) => state.detailed.includes(id)).map((id) => [id, details()]))),
      withoutDetails: async () => state.without,
      readFailed: async () => state.failed,
      sales: async () => {
        state.salesReads += 1;
        if (state.sales instanceof Error) throw state.sales;
        return state.sales;
      },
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

  it('keeps the tokens whose read failed, so the section counts them as tried, and drops one that gets details', async () => {
    const { state, service } = setup(null);
    state.failed = [tokenId(197), tokenId(1)];
    await service.tick();
    const held = () => spotRegistrySchema.parse(JSON.parse(state.stored as string));
    expect(held().readFailed).toEqual([tokenId(197)]);

    state.failed = [];
    await service.tick();
    expect(held().readFailed).toEqual([tokenId(197)]);
    expect(state.writes).toBe(1);
  });

  const sale = (name: string, over: Partial<AuctionInfo> = {}): AuctionInfo => ({ name, time: NOW - 86_400_000, deployer: '0xDEF', deployGas: '-612.5', ...over });
  const held = (state: { stored: string | null | undefined }) => spotRegistrySchema.parse(JSON.parse(state.stored as string));
  const fromSale = { source: 'sale', deployer: '0xdef', deployedAt: NOW - 86_400_000, deployGas: 612.5, maxSupply: null };

  it('learns a token without details from the one sale that names it, and lets details that show up replace it', async () => {
    const { state, service } = setup(null);
    state.without = [tokenId(400)];
    state.sales = [sale('LONE'), sale('NEWT')];
    await service.tick();
    // NEWT is named too, but it is not a token without details: it waits for them.
    expect(held(state).tokens).toEqual({ [tokenId(1)]: expect.anything(), [tokenId(400)]: fromSale });
    expect(held(state).withoutDetails).toEqual([tokenId(400)]);

    // Nothing left to learn: the sales are not read again, and nothing is written.
    await service.tick();
    expect([state.salesReads, state.writes]).toEqual([1, 1]);
    expect(state.asked[1]).toContain(tokenId(400));

    state.detailed = [tokenId(1), tokenId(400)];
    await service.tick();
    expect(held(state).tokens[tokenId(400)]).toMatchObject({ source: 'details', deployer: '0xabc', maxSupply: 1000 });
    expect(held(state).withoutDetails).toEqual([]);
  });

  it('keeps what the summaries gave when the sales cannot be read', async () => {
    const { state, service } = setup(null);
    state.without = [tokenId(400)];
    state.sales = new Error('redis down');
    await service.tick();
    expect(Object.keys(held(state).tokens)).toEqual([tokenId(1)]);
    state.sales = [sale('LONE')];
    await service.tick();
    expect(held(state).tokens[tokenId(400)]).toEqual(fromSale);
  });

  it('never writes over a registry it could not read', async () => {
    const { state, service } = setup(undefined);
    await service.tick();
    expect(state.asked).toEqual([]);
    expect(state.writes).toBe(0);
  });
});

const page = (rows: Array<[string, number]>, total = 100, token = 'PURR') => ({
  token,
  holders: rows.map(([address, amount]) => ({ address, amount }) as never),
  holdersCount: rows.length,
  totalBalance: total,
  lastUpdate: 1_700_000_000,
});

describe('a holder check', () => {
  it('keeps the share of the largest holder and the balance of the system address', () => {
    expect(holderCheckOf(page([['0xaa', 60], ['0x2000000000000000000000000000000000000001', 5]]), '0x2000000000000000000000000000000000000001', NOW)).toEqual({
      largestShare: 0.6,
      largestHolder: '0xaa',
      heldOutside: 40,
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
  /** The token the holders service answers for, when not the one asked. */
  let answersAs: string | null;

  const deps = (): SpotHolderChecksDeps => ({
    model: async () => model(),
    registry: async () => registry(),
    holders: async (name) => {
      asked.push(name);
      if (fail) throw new Error('down');
      return page([['0xAA', 10]], 100, answersAs ?? name) as never;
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
    answersAs = null;
  });

  it('reads one list a tick, the most traded first, only for the tokens it is of use for', async () => {
    const service = new SpotHolderChecksService(deps());
    for (let i = 0; i < 6; i++) await service.tick();
    // NEWT is new and DUST has a placeholder supply; UBTC is bridged (the facts of its list); the others need theirs for a cap.
    expect(asked).toEqual(['HYPE', 'UBTC', 'PURR', 'QUSD']);
    const kept = spotHolderChecksSchema.parse(JSON.parse(stored as string)).tokens;
    expect(Object.keys(kept)).toEqual([tokenId(150), tokenId(197), tokenId(1), tokenId(230)]);
    expect(kept[tokenId(197)]).toMatchObject({ largestShare: 0.1, largestHolder: '0xaa', heldOutside: 90 });

    now += SPOT_HOLDER_CHECK_EVERY_MS;
    await service.tick();
    expect(asked.slice(4)).toEqual(['HYPE']);
  });

  it('never keeps the list of another token under a name', async () => {
    answersAs = 'UHYPE';
    const service = new SpotHolderChecksService(deps());
    await service.tick();
    expect(asked).toEqual(['HYPE']);
    expect(stored).toBeNull();
  });

  it('leaves a list that fails for half an hour and goes on with the next token', async () => {
    fail = true;
    const service = new SpotHolderChecksService(deps());
    await service.tick();
    await service.tick();
    expect(asked).toEqual(['HYPE', 'UBTC']);
    await service.tick();
    await service.tick();
    await service.tick();
    expect(asked).toEqual(['HYPE', 'UBTC', 'PURR', 'QUSD']);

    now += SPOT_HOLDER_CHECK_RETRY_MS;
    fail = false;
    await service.tick();
    expect(asked.slice(4)).toEqual(['HYPE']);
  });
});
