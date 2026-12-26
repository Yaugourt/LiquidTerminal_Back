/** Whose holder list the section reads: made-up markets, no I/O. */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_HOLDER_LIST_MIN_VOLUME_USD, SPOT_HOLDER_LISTS_MAX } from '../../../src/constants/spot';
import { spotHolderCheckSchema } from '../../../src/contracts/spot/copies';
import { spotHolderCandidates } from '../../../src/services/spot/section/spot.holder-check';
import type { SpotModel } from '../../../src/services/spot/section/spot.model';
import { manyPairs, model, NOW, record, registry, tokenId } from '../../fixtures/spot/market';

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

  it('are never asked under the name the site shows for another token', () => {
    const market = quiet(4);
    const rename = (from: string, to: string) => (market.tokens.find((token) => token.name === from)!.name = to);
    // The site calls UPUMP "PUMP": asked for "PUMP", the holders service would read UPUMP.
    rename('T1', 'UPUMP');
    rename('T2', 'PUMP');
    expect(names(market)).toEqual(['UPUMP', 'T3', 'T4']);
  });
});

describe('a holder check kept before its largest holder was', () => {
  it('stays readable', () => {
    const before = { largestShare: 0.4, systemBalance: 0, holders: 3, listAt: NOW, checkedAt: NOW };
    expect(spotHolderCheckSchema.parse(before)).toEqual({ ...before, largestHolder: null, heldOutside: null });
  });
});
