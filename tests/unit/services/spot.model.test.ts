/** The spot model and the market cap rule, on a made-up market. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_CAP_REASONS } from '../../../src/contracts/spot/overview';
import { newTokenAgeDays, spotMarketCap, spotSystemAddress } from '../../../src/services/spot/section/spot.market-cap';
import { spotPairRef } from '../../../src/services/spot/section/spot.model';
import { SpotModelReader } from '../../../src/services/spot/section/spot.model.reader';
import { DAY, holderCheck, model, NOW, RAW, record, UNIT } from '../../fixtures/spot/market';

describe('the spot model', () => {
  const built = model();
  const byCoin = new Map(built.pairs.map((pair) => [pair.coin, pair]));

  it('leaves out the token the site no longer lists, every pair that has it, and the contexts that are not a spot pair', () => {
    expect(built.tokens.map((token) => token.index)).toEqual([0, 1, 2, 3, 150, 197, 230, 400]);
    expect([...byCoin.keys()].sort()).toEqual(['@107', '@142', '@2', '@207', '@230', '@3', '@9', 'PURR/USDC']);
  });

  it('prices a volume with the mid of its quote token against USDC', () => {
    expect(byCoin.get('@107')?.volumeUsd).toBe(900_000);
    // 100 QUSD at 0.5.
    expect(byCoin.get('@207')?.volumeUsd).toBe(50);
  });

  it('leaves a pair unpriced, not at 0, when its quote has no price', () => {
    expect(byCoin.get('@9')).toMatchObject({ volumeQuote: 7, volumeUsd: null });
    expect(built.volumeUsd).toBe(50_000 + 200_000 + 900_000 + 400_000 + 50 + 30_000);
  });

  it('ranks base tokens by the volume of their pairs, and reads price and supply on the USDC pair', () => {
    expect(built.ranked.map((market) => market.token.name).slice(0, 4)).toEqual(['HYPE', 'UBTC', 'NEWT', 'PURR']);
    expect(built.markets.get(150)).toMatchObject({ volumeUsd: 900_050, usdcPair: { coin: '@107' } });
    expect(built.markets.has(400)).toBe(false);
  });

  it('names a pair by its two tokens and keys it by its coin', () => {
    expect(spotPairRef(byCoin.get('@207')!)).toEqual({ coin: '@207', name: 'HYPE/QUSD', base: { index: 150, name: 'HYPE' }, quote: { index: 230, name: 'QUSD' } });
  });
});

describe('the model reader', () => {
  it('builds the model once per write of the poller, and keeps the last one when Redis fails', async () => {
    let at = 1;
    let fail = false;
    const reads: string[] = [];
    const reader = new SpotModelReader(async (key) => {
      reads.push(key);
      if (fail) throw new Error('down');
      return key === 'spot:raw_data' ? JSON.stringify(RAW) : String(at);
    });
    const first = await reader.get();
    expect(await reader.get()).toBe(first);
    expect(reads.filter((key) => key === 'spot:raw_data')).toHaveLength(1);

    at = 2;
    const second = await reader.get();
    expect(second).not.toBe(first);
    expect(second?.readAt).toBe(2);

    fail = true;
    expect(await reader.get()).toBe(second);
  });
});

describe('the market cap rule', () => {
  const built = model();
  const cap = (index: number, over: { record?: ReturnType<typeof record>; holders?: ReturnType<typeof holderCheck> } = {}) => {
    const token = built.tokens.find((t) => t.index === index)!;
    return spotMarketCap(token, built.markets.get(index) ?? null, 'record' in over ? over.record : record(), over.holders, NOW);
  };

  it('gives circulating supply x the price of the USDC pair when the supply can be checked', () => {
    expect(cap(1, { holders: holderCheck() })).toEqual({ usd: 1_200, reason: null, largestHolderShare: null });
  });

  it('gives the first reason that holds, in the order of the contract', () => {
    const reasons = [
      cap(3, { record: undefined }),
      // A placeholder supply on a bridged token: the placeholder comes first.
      cap(3, { record: record({ deployer: UNIT }) }),
      cap(197, { record: record({ deployer: UNIT, deployedAt: NOW - DAY }) }),
      cap(2, { record: record({ deployedAt: NOW - 10 * DAY }) }),
      cap(400),
      cap(1),
      cap(1, { holders: holderCheck({ systemBalance: 1, largestShare: 0.9 }) }),
      cap(1, { holders: holderCheck({ largestShare: 0.9 }) }),
    ].map((result) => result.reason);
    expect(reasons).toEqual([...SPOT_CAP_REASONS]);
  });

  it('keeps a token whose system address holds supply that the circulating supply already leaves out', () => {
    // HYPE circulates 300 of 1000: its system address balance is not counted.
    expect(cap(150, { holders: holderCheck({ systemBalance: 500, largestShare: 0.41 }) })).toEqual({ usd: 6_000, reason: null, largestHolderShare: null });
  });

  it('says whose share it is with one_holder and system_reserve', () => {
    expect(cap(1, { holders: holderCheck({ largestShare: 0.9 }) }).largestHolderShare).toBe(0.9);
    expect(cap(1, { holders: holderCheck({ systemBalance: 1, largestShare: 0.3 }) }).largestHolderShare).toBe(0.3);
  });

  it('does not use a holder check older than two days', () => {
    expect(cap(1, { holders: holderCheck({ checkedAt: NOW - 3 * DAY }) }).reason).toBe('holders_unread');
  });

  it('calls a token new for 60 days, and never a genesis token', () => {
    expect(newTokenAgeDays(record({ deployedAt: NOW - 59 * DAY }), NOW)).toBe(59);
    expect(newTokenAgeDays(record({ deployedAt: NOW - 60 * DAY }), NOW)).toBeNull();
    expect(newTokenAgeDays(record(), NOW)).toBeNull();
  });

  it('knows that HYPE has its own system address', () => {
    expect(spotSystemAddress(150)).toBe('0x2222222222222222222222222222222222222222');
    expect(spotSystemAddress(1)).toBe('0x2000000000000000000000000000000000000001');
  });
});
