/** Whose holder list the section reads: made-up markets, no I/O. */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_HOLDER_LIST_MIN_VOLUME_USD, SPOT_HOLDER_LISTS_MAX } from '../../../src/constants/spot';
import { spotHolderCheckSchema } from '../../../src/contracts/spot/copies';
import { spotTokens } from '../../../src/services/spot/overview/spot.overview.market';
import { spotHolderCandidates } from '../../../src/services/spot/section/spot.holder-check';
import type { SpotModel } from '../../../src/services/spot/section/spot.model';
import { holderCheck, manyPairs, model, NOW, record, registry, tokenId, UNIT } from '../../fixtures/spot/market';

/** Every token of `market` read, born at genesis: each passes the reasons of the cap rule before the holders. */
const known = (market: SpotModel) => ({ withoutDetails: [], tokens: Object.fromEntries(market.tokens.map((token) => [token.tokenId, record()])) });

const names = (market: SpotModel, records = known(market)): string[] => spotHolderCandidates(market, records, NOW).map((token) => token.name);

/** `count` tokens under the volume floor, `T1` the most traded. */
const quiet = (count: number) => manyPairs(count, (index) => SPOT_HOLDER_LIST_MIN_VOLUME_USD - index);

describe('the holder lists read', () => {
  it('are those of the tokens from the volume floor, and of the ten most traded whatever theirs', () => {
    const market = manyPairs(14, (index) => (index === 12 ? SPOT_HOLDER_LIST_MIN_VOLUME_USD : SPOT_HOLDER_LIST_MIN_VOLUME_USD - index));
    expect(names(market)).toEqual(['T12', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9']);
    expect(names(quiet(14))).toHaveLength(10);
  });

  it('are forty at most, the most traded first', () => {
    const market = manyPairs(SPOT_HOLDER_LISTS_MAX + 5, (index) => SPOT_HOLDER_LIST_MIN_VOLUME_USD * (100 - index));
    const read = names(market);
    expect(read).toHaveLength(SPOT_HOLDER_LISTS_MAX);
    expect(read[0]).toBe('T1');
    expect(read).not.toContain(`T${SPOT_HOLDER_LISTS_MAX + 1}`);
  });

  it('are those of the bridged tokens too, never of a placeholder supply, a new token or a token not read', () => {
    // UBTC is bridged, NEWT is ten days old, DUST has a placeholder supply.
    expect(spotHolderCandidates(model(), registry(), NOW).map((token) => token.name)).toEqual(['HYPE', 'UBTC', 'PURR', 'QUSD']);
    const records = registry();
    delete records.tokens[tokenId(150)];
    expect(spotHolderCandidates(model(), records, NOW).map((token) => token.name)).toEqual(['UBTC', 'PURR', 'QUSD']);
    expect(spotHolderCandidates(model(), null, NOW)).toEqual([]);
  });

  it('are never asked under a name two tokens share, whatever its case', () => {
    const market = quiet(4);
    market.tokens.find((token) => token.name === 'T2')!.name = 't1';
    expect(names(market)).toEqual(['T3', 'T4']);
  });

  it('are asked under a token\'s own name, even when the site shows another token under it', () => {
    const market = quiet(4);
    const rename = (from: string, to: string) => (market.tokens.find((token) => token.name === from)!.name = to);
    // The site calls UPUMP "PUMP"; asked for "PUMP", the holders service reads PUMP.
    rename('T1', 'UPUMP');
    rename('T2', 'PUMP');
    expect(names(market)).toEqual(['UPUMP', 'PUMP', 'T3', 'T4']);
  });
});

describe('the ten tokens of the Overview', () => {
  const market = manyPairs(20, (index) => 1_000_000 - index);
  const records = known(market);
  records.tokens[tokenId(3)] = record({ deployer: UNIT });
  const checks = (tokens: ReturnType<typeof names>) => ({
    tokens: Object.fromEntries(market.tokens.filter((token) => tokens.includes(token.name)).map((token) => [token.tokenId, holderCheck({ largestShare: 0.3 })])),
  });

  it('answer the same with the lists of every candidate as with those of the ten alone', () => {
    const read = names(market, records);
    expect(read).toHaveLength(20);
    // What the Overview needs: the ten most traded, less the bridged one.
    const own = ['T1', 'T2', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10'];
    expect(read.slice(0, 10)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10']);
    expect(spotTokens(market, records, checks(read), NOW)).toEqual(spotTokens(market, records, checks(own), NOW));
  });
});

describe('a holder check kept before its largest holder was', () => {
  it('stays readable', () => {
    const before = { largestShare: 0.4, systemBalance: 0, holders: 3, listAt: NOW, checkedAt: NOW };
    expect(spotHolderCheckSchema.parse(before)).toEqual({ ...before, largestHolder: null, heldOutside: null });
  });
});
