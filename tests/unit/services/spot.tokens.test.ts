/** The rows and blocks of the Spot Tokens tab and the service that serializes them: made-up copies, no I/O. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_HOLDER_CHECK_MAX_AGE_MS } from '../../../src/constants/spot';
import type { SpotHolderChecks } from '../../../src/contracts/spot/copies';
import { spotTokensAnswerSchema } from '../../../src/contracts/spot/tokens';
import { SPOT_REASON } from '../../../src/contracts/spot/status';
import { spotMarketCap, spotSystemAddress } from '../../../src/services/spot/section/spot.market-cap';
import { buildSpotTokens, hasSpotTokensData, type SpotTokensInput } from '../../../src/services/spot/tokens/spot.tokens';
import { SpotTokensService, type SpotTokensDeps } from '../../../src/services/spot/tokens/spot.tokens.service';
import { DAY, holderCheck, manyPairs, model, NOW, READ_AT, record, registry, tokenId, UNIT } from '../../fixtures/spot/market';

const MINUTE = 60_000;
/** HYPE, UBTC, PURR and QUSD: the tokens of the fixture whose list is read. */
const READ = [150, 197, 1, 230];

const checks = (over: Record<number, Parameters<typeof holderCheck>[0]> = {}): SpotHolderChecks => ({
  tokens: Object.fromEntries(READ.map((index) => [tokenId(index), holderCheck(over[index])])),
});

/** Every token read: LONE is one Hyperliquid gives no details for. */
const read = () => ({ ...registry(), withoutDetails: [tokenId(400)] });

/** The fixture without its pair quoted in an unpriced token, which makes every block of the market `partial`. */
const priced = () => {
  const market = model();
  market.pairs = market.pairs.filter((pair) => pair.coin !== '@9');
  return market;
};

const input = (over: Partial<SpotTokensInput> = {}): SpotTokensInput => ({
  model: model(),
  registry: read(),
  holders: checks(),
  holdersEnabled: true,
  now: NOW,
  ...over,
});

const build = (over: Partial<SpotTokensInput> = {}) => buildSpotTokens(input(over));
const rowsOf = (over: Partial<SpotTokensInput> = {}) => build(over).tokens.data!.rows;
const rowOf = (name: string, over: Partial<SpotTokensInput> = {}) => rowsOf(over).find((row) => row.name === name)!;

describe('the Spot Tokens tab', () => {
  const answer = build();

  it('answers the contract, every block ok once everything is read', () => {
    expect(() => spotTokensAnswerSchema.parse(answer)).not.toThrow();
    const { asOf: _asOf, ...blocks } = build({ model: priced() });
    expect(Object.values(blocks).map((block) => block.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(answer.glance).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.PAIRS_UNPRICED], readAt: READ_AT });
    expect(answer.tokens.source).toEqual(['hyperliquid', 'liquidterminal']);
  });

  it('gives every listed token once, the most traded first, the removed one never', () => {
    expect(rowsOf().map((row) => [row.name, row.volume24h])).toEqual([
      ['HYPE', 900_050],
      ['UBTC', 400_000],
      ['NEWT', 200_000],
      ['PURR', 50_000],
      ['QUSD', 30_000],
      ['DUST', 0],
      ['USDC', null],
      ['LONE', null],
    ]);
  });

  it('says why a figure is not there, never 0', () => {
    expect(rowOf('USDC')).toMatchObject({ pairs: 6, basePairs: 0, volumeReason: 'quote_only', priceReason: 'quote_only', supplyReason: 'quote_only', deployerReason: 'no_deployer' });
    expect(rowOf('LONE')).toMatchObject({ pairs: 0, volumeReason: 'no_pair', priceReason: 'no_pair', supplyReason: 'no_pair', deployerReason: 'no_details', bridged: null, capReason: 'details_unread' });
    expect(rowOf('DUST')).toMatchObject({ pairs: 2, basePairs: 1, volume24h: 0, volumeReason: null, price: null, priceReason: 'no_mid', supply: null, supplyReason: 'placeholder_supply', capReason: 'placeholder_supply' });
    expect(rowOf('LONE', { registry: registry() }).deployerReason).toBe('details_unread');
  });

  it('gives the market cap of the one rule of the section, and its reason', () => {
    const market = model();
    const holders = checks();
    for (const row of rowsOf()) {
      const token = market.tokens.find((entry) => entry.index === row.index)!;
      const cap = spotMarketCap(token, market.markets.get(row.index) ?? null, read().tokens[row.tokenId], holders.tokens[row.tokenId], NOW);
      expect([row.name, row.marketCap, row.capReason]).toEqual([row.name, cap.usd, cap.reason]);
    }
    expect(rowOf('HYPE')).toMatchObject({ price: 20, supply: 300, marketCap: 6_000, capReason: null });
    expect(rowOf('NEWT')).toMatchObject({ capReason: 'new_token', ageDays: 10, marketCap: null });
    expect(rowOf('UBTC')).toMatchObject({ capReason: 'bridged', bridged: true, deployer: UNIT, marketCap: null });
  });

  it('gives the facts of a list read in the last 48 hours, those of a bridged token too', () => {
    const system = spotSystemAddress(197);
    const holders = checks({ 197: { largestShare: 0.9, largestHolder: system, heldOutside: 100, systemBalance: 900 } });
    expect(rowOf('UBTC', { holders })).toMatchObject({ holderAddress: system, holderShare: 0.9, holderIsSystem: true, heldOutside: 100, systemHeld: 900, marketCap: null });
    expect(rowOf('HYPE')).toMatchObject({ holderIsSystem: false, holderListAt: NOW - 3_600_000 });
    const none = { holderAddress: null, holderShare: null, holderIsSystem: null, heldOutside: null, systemHeld: null, holderListAt: null };
    expect(rowOf('NEWT')).toMatchObject(none);
    expect(rowOf('HYPE', { holders: checks({ 150: { checkedAt: NOW - SPOT_HOLDER_CHECK_MAX_AGE_MS - 1 } }) })).toMatchObject({ ...none, capReason: 'holders_unread' });
  });

  it('keeps the share of a list kept before its largest holder was', () => {
    const holders = checks({ 150: { largestHolder: null, heldOutside: null } });
    expect(rowOf('HYPE', { holders })).toMatchObject({ holderShare: 0.2, holderAddress: null, holderIsSystem: null, heldOutside: null, marketCap: 6_000 });
  });

  it('counts the ribbon from the same rows', () => {
    const holders = checks({ 197: { largestShare: 0.9, listAt: NOW - 2 * DAY } });
    expect(build({ holders }).glance.data).toEqual({
      tokens: { total: 8, withPair: 7 },
      base: { total: 6, traded: 5 },
      holderLists: { read: 4, overHalf: 1, oldestAt: NOW - 2 * DAY, newestAt: NOW - 3_600_000 },
      bridged: { tokens: 1, baseTokens: 1, knownDeployers: 2 },
      deployers: { addresses: 2, oneToken: 2, tokens: 2, withoutDetails: 1, unread: 0 },
    });
  });

  it('adds up the bridged assets, by their deployers', () => {
    expect(answer.bridged.data).toEqual({
      figuresReady: true,
      volume24h: 400_000,
      share: 400_000 / 1_580_050,
      holderShare: { lists: 1, min: 0.2, max: 0.2 },
      deployers: [{ address: UNIT, name: 'Unit', tokens: 1, baseTokens: 1 }],
    });
  });

  it('ranks the deployers by their tokens, naming the bridge deployers only', () => {
    expect(answer.deployers.data).toEqual({
      rows: [
        { address: UNIT, name: 'Unit', tokens: 1, baseTokens: 1, volume24h: 400_000, lastLaunchAt: NOW - 400 * DAY },
        { address: '0x' + 'a'.repeat(40), name: null, tokens: 1, baseTokens: 1, volume24h: 200_000, lastLaunchAt: NOW - 10 * DAY - 60_000 },
      ],
      topShare: 1,
    });
  });

  it('splits the base tokens by what their cap stands on, no basis without a token', () => {
    const basis = answer.basis.data!;
    expect(basis.rows.map((row) => [row.basis, row.tokens, row.volume24h])).toEqual([
      ['verified', 3, 980_050],
      ['placeholder_supply', 1, 0],
      ['bridged', 1, 400_000],
      ['new_token', 1, 200_000],
    ]);
    expect(basis.rows.reduce((sum, row) => sum + row.share!, 0)).toBeCloseTo(1, 9);
    expect(basis.rules).toEqual({ holderListMinVolumeUsd: 10_000, holderLists: 40, oneHolderShare: 0.5, reserveSupplyGap: 0.01, newTokenDays: 60 });
  });

  it('says the lists are missing while one the section reads is not there', () => {
    const missing = checks();
    delete missing.tokens[tokenId(230)];
    const built = build({ model: priced(), holders: missing });
    for (const block of [built.glance, built.tokens, built.bridged, built.basis]) expect(block).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.HOLDERS_UNREAD] });
    expect(built.deployers.status).toBe('ok');
    // The lists held are still in the answer, and named as a source.
    expect(built.tokens.source).toEqual(['hyperliquid', 'liquidterminal']);
    expect(build({ model: priced(), holders: null }).glance.data!.holderLists).toEqual({ read: 0, overHalf: 0, oldestAt: null, newestAt: null });
  });

  it('gives no holder fact and no cap that needs one while the checks are switched off', () => {
    const built = build({ model: priced(), holdersEnabled: false });
    expect(built.tokens).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.HOLDERS_OFF] });
    expect(built.glance.data!.holderLists).toBeNull();
    expect(built.bridged.data!.holderShare).toBeNull();
    expect(built.tokens.data!.rows.every((row) => row.holderShare === null && row.marketCap === null)).toBe(true);
  });

  it('keeps what needs no details while no token is read', () => {
    const built = build({ model: priced(), registry: null });
    expect(built.glance).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.DEPLOYERS_UNREAD] });
    expect(built.glance.data).toMatchObject({ tokens: { total: 8 }, bridged: null, deployers: null });
    for (const block of [built.bridged, built.deployers]) expect(block).toMatchObject({ status: 'unavailable', data: null, reasons: [SPOT_REASON.DEPLOYERS_UNREAD] });
    expect(built.tokens).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.DETAILS_UNREAD] });
    expect(built.basis.data!.rows.map((row) => [row.basis, row.tokens])).toEqual([['details_unread', 6]]);
    expect(() => spotTokensAnswerSchema.parse(built)).not.toThrow();
  });

  it('keeps the figures of an old market copy and calls them stale', () => {
    const built = build({ model: priced(), now: NOW + 10 * MINUTE });
    expect(built.tokens).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.MARKET_STALE] });
    expect(built.deployers.status).toBe('stale');
  });

  it('has nothing to show without the market: the blocks say why', () => {
    const built = build({ model: null });
    expect(hasSpotTokensData(built)).toBe(false);
    expect(built.tokens.reasons).toEqual([SPOT_REASON.MARKET_NO_COPY]);
    expect(built.basis.reasons).toEqual([SPOT_REASON.MARKET_NO_COPY]);
    expect(() => spotTokensAnswerSchema.parse(built)).not.toThrow();
  });
});

describe('the Spot Tokens service', () => {
  const setup = () => {
    const copies = { model: model(), registry: read(), holders: checks() };
    const clock = { now: NOW };
    const deps: SpotTokensDeps = {
      model: async () => copies.model,
      registry: async () => copies.registry,
      holders: async () => copies.holders,
      switches: { section: () => true, holderChecks: () => true },
      now: () => clock.now,
    };
    return { copies, clock, deps, service: new SpotTokensService(deps) };
  };

  it('builds again when the holder checks change', async () => {
    const { copies, clock, service } = setup();
    const first = (await service.get())!;
    clock.now += 6_000;
    expect(await service.get()).toBe(first);

    copies.holders = checks({ 150: { largestShare: 0.7 } });
    clock.now += 6_000;
    expect((await service.get())!.etag).not.toBe(first.etag);
  });

  it('gives nothing when switched off or with no market', async () => {
    const off = setup();
    off.deps.switches.section = () => false;
    expect(await off.service.get()).toBeNull();

    const cold = setup();
    cold.deps.model = async () => {
      throw new Error('Redis is down');
    };
    expect(await cold.service.get()).toBeNull();
  });
});

describe('whether the bridged figures can be shown', () => {
  /** 21 base tokens, `T1` the most traded; the registry holds the details of the indexes given. */
  const cold = (read: number[], over: { withoutDetails?: number[]; readFailed?: number[] } = {}) =>
    build({
      model: manyPairs(21),
      registry: {
        tokens: Object.fromEntries(read.map((index) => [tokenId(index), record()])),
        withoutDetails: (over.withoutDetails ?? []).map(tokenId),
        readFailed: (over.readFailed ?? []).map(tokenId),
      },
    }).bridged.data!.figuresReady;
  const top = (last: number) => Array.from({ length: last }, (_, i) => i + 1);

  it('is no while one of the 20 most traded base tokens has not been tried', () => {
    expect(cold([1])).toBe(false);
    expect(cold(top(19))).toBe(false);
  });

  it('is yes once all 20 were tried, whatever the less traded ones', () => {
    expect(cold(top(20))).toBe(true);
  });

  it('counts a token Hyperliquid gives no details for as tried, so it always ends', () => {
    expect(cold(top(19), { readFailed: [20] })).toBe(true);
    expect(cold(top(19), { withoutDetails: [20] })).toBe(true);
  });
});
