/**
 * The data indexer's REST list sends two rows under one tid for most liquidations: a priced row
 * and a liquidator-only row, either first. `onePerTid` decides which one a writer keeps.
 */
import { isPricedLiquidation, onePerTid } from '../../../src/utils/liquidation-pricing';

interface Row {
  tid: bigint;
  liqDir: string | null;
  notionalTotal: number;
  tag: string;
}
const priced = (tid: number, tag: string): Row => ({ tid: BigInt(tid), liqDir: 'Long', notionalTotal: 100, tag });
const empty = (tid: number, tag: string): Row => ({ tid: BigInt(tid), liqDir: null, notionalTotal: 0, tag });
const keep = (rows: Row[]): string[] =>
  onePerTid(rows, (r) => isPricedLiquidation(r.liqDir, r.notionalTotal)).map((r) => r.tag);

describe('isPricedLiquidation', () => {
  it('is a row with a side or a notional above zero', () => {
    expect(isPricedLiquidation('Long', 0)).toBe(true);
    expect(isPricedLiquidation('Short', 0)).toBe(true);
    expect(isPricedLiquidation(null, 0.01)).toBe(true);
    expect(isPricedLiquidation(null, 0)).toBe(false);
    expect(isPricedLiquidation(undefined, 0)).toBe(false);
  });
});

describe('onePerTid', () => {
  it('keeps the priced row when the empty row of the pair comes first', () => {
    expect(keep([empty(1, 'empty'), priced(1, 'priced')])).toEqual(['priced']);
  });

  it('keeps the priced row when it comes first', () => {
    expect(keep([priced(1, 'priced'), empty(1, 'empty')])).toEqual(['priced']);
  });

  it('keeps the first of two empty rows', () => {
    expect(keep([empty(1, 'first'), empty(1, 'second')])).toEqual(['first']);
  });

  it('keeps the first of two priced rows', () => {
    expect(keep([priced(1, 'first'), priced(1, 'second')])).toEqual(['first']);
    expect(keep([empty(1, 'e'), priced(1, 'first'), priced(1, 'second')])).toEqual(['first']);
  });

  it('keeps a single row, empty or priced, as it is', () => {
    expect(keep([priced(1, 'p')])).toEqual(['p']);
    expect(keep([empty(1, 'e')])).toEqual(['e']);
    expect(keep([])).toEqual([]);
  });

  it('keeps one row per tid in order of first appearance', () => {
    const rows = [empty(2, 'e2'), priced(1, 'p1'), priced(2, 'p2'), empty(1, 'e1'), empty(3, 'e3')];
    expect(keep(rows)).toEqual(['p2', 'p1', 'e3']);
  });
});
