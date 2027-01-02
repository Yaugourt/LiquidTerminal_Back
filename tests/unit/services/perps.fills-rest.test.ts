import { tradesFromRestFills } from '../../../src/services/perps/perps.fills-rest';

const row = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  user: '0xAAA', coin: 'BTC', px: 100, sz: 2_000, side: 'B', time: '2026-12-06T11:10:37.192000', dir: 'Open Long', tid: 1, fee: 10, notional: 200_000, isLiquidation: 0, liquidationRole: 'none', ...overrides,
});

describe('the provider fills list as large trades', () => {
  it('makes one trade of the two rows of a trade id, wallets lower-cased, the time in ms', () => {
    const { trades, oldestMs, skipped } = tradesFromRestFills([row({ side: 'B', user: '0xBUY', fee: 70 }), row({ side: 'A', user: '0xSELL', fee: -6, dir: 'Open Short' })]);
    expect(skipped).toBe(0);
    expect(oldestMs).toBe(Date.parse('2026-12-06T11:10:37.192Z'));
    expect(trades).toEqual([
      expect.objectContaining({ tid: 1, time: Date.parse('2026-12-06T11:10:37.192Z'), coin: 'BTC', notionalUsd: 200_000, buyer: '0xbuy', seller: '0xsell', takerSide: 'B', takerBasis: 'fee', dir: 'Open Long', liquidation: false }),
    ]);
  });

  it('leaves the taker unknown for a trade whose other row is not on the page, and for equal fee rates', () => {
    const alone = tradesFromRestFills([row({ tid: 2 })]).trades[0];
    expect(alone).toMatchObject({ takerSide: null, takerBasis: null, buyer: '0xaaa', seller: null });
    const tie = tradesFromRestFills([row({ tid: 3, side: 'B', fee: 10 }), row({ tid: 3, side: 'A', fee: 10, user: '0xb' })]).trades[0];
    expect(tie.takerSide).toBeNull();
  });

  it('knows a liquidation from the marker of either row', () => {
    const rows = [row({ tid: 4, side: 'B', isLiquidation: 1, liquidationRole: 'liquidated' }), row({ tid: 4, side: 'A', isLiquidation: 1, liquidationRole: 'liquidator', user: '0xb', fee: -1 })];
    expect(tradesFromRestFills(rows).trades[0].liquidation).toBe(true);
  });

  it('leaves out spot pairs, HIP-4 outcomes and rows under the floor, and counts what it cannot read', () => {
    const { trades, skipped } = tradesFromRestFills([
      row({ tid: 5, coin: '@107' }),
      row({ tid: 6, coin: 'PURR/USDC' }),
      row({ tid: 7, coin: '#12' }),
      row({ tid: 8, notional: 99_999 }),
      row({ tid: 9, coin: 'xyz:GOLD' }),
      row({ tid: 'x' }),
      row({ side: 'X' }),
      'nope',
      null,
    ]);
    expect(trades.map((t) => t.coin)).toEqual(['xyz:GOLD']);
    expect(skipped).toBe(4);
  });

  it('takes the size from px x sz when the row has no notional, and reads an empty or foreign answer as nothing', () => {
    expect(tradesFromRestFills([row({ notional: undefined, px: 50_000, sz: 3 })]).trades[0].notionalUsd).toBe(150_000);
    expect(tradesFromRestFills({ data: [] })).toEqual({ trades: [], oldestMs: null, skipped: 0 });
    expect(tradesFromRestFills(undefined).trades).toEqual([]);
  });
});
