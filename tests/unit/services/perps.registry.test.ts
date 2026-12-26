/** The markets a free `market` or `coin` parameter may name. */
import { knownMarkets, marketRegistry } from '../../../src/services/perps/perps.registry';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';

describe('the known markets', () => {
  const known = knownMarkets(['BTC', 'xyz:SOXL'], ['BTC', 'XYZ:SOXL', 'xyz:OLD', '@107']);

  it('count each market once, however many spellings it has', () => {
    expect(known.size).toBe(4);
  });

  it('match a spelling exactly, case included (what the historical routes always did)', () => {
    expect(known.has('BTC')).toBe(true);
    expect(known.has('XYZ:SOXL')).toBe(true);
    expect(known.has('btc')).toBe(false);
    expect(known.has('xyz:soxl')).toBe(false);
  });

  it('resolve a name whatever its case to the market list\'s spelling and every spelling the table may hold', () => {
    expect(known.resolve('xyz:soxl')).toEqual({ market: 'xyz:SOXL', coins: ['xyz:SOXL', 'XYZ:SOXL'] });
    expect(known.resolve('btc')).toEqual({ market: 'BTC', coins: ['BTC'] });
  });

  it('keep a delisted market the table still holds', () => {
    expect(known.resolve('XYZ:old')).toEqual({ market: 'xyz:OLD', coins: ['xyz:OLD'] });
    expect(known.resolve('@107')).toEqual({ market: '@107', coins: ['@107'] });
  });

  it('refuse anything else', () => {
    expect(known.resolve('ETH')).toBeNull();
    expect(known.resolve('')).toBeNull();
    expect(known.resolve('__proto__')).toBeNull();
    expect(known.resolve('constructor')).toBeNull();
  });

  it('are empty without a list and without a table', () => {
    expect(knownMarkets([], []).size).toBe(0);
    expect(knownMarkets([], []).resolve('BTC')).toBeNull();
  });
});

describe('the registry of a snapshot', () => {
  it('is the id of every row, and empty without a snapshot', () => {
    const snapshot = { perps: { rows: [{ id: 'BTC' }, { id: 'xyz:SOXL' }] } } as unknown as PerpsSnapshot;
    expect(marketRegistry(snapshot)).toEqual(['BTC', 'xyz:SOXL']);
    expect(marketRegistry(null)).toEqual([]);
  });
});
