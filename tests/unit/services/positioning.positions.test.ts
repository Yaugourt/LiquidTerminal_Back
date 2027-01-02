/**
 * The positions copy the positioning loop derives from the states it holds, on 40 real clearinghouse states read from
 * Hyperliquid's public info API (tests/fixtures/traders/exposure-states.json), against a recount with plain loops.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { positionsCopySchema } from '../../../src/contracts/traders/exposure';
import { positionCopy, positionsCopy } from '../../../src/services/positioning/positioning.positions';

const recorded = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/exposure-states.json'), 'utf8')) as {
  readAt: number;
  states: Array<{ address: string; state: { time: number; assetPositions: Array<{ position: Record<string, any> }> } }>;
};
const read = recorded.states.map((s) => ({ pick: { address: s.address }, state: s.state }));

describe('the positions copy of the recorded states', () => {
  const copy = positionsCopy(recorded.readAt, 80, read);

  it('fits its schema and has one row per member read, in order', () => {
    expect(positionsCopySchema.safeParse(copy).success).toBe(true);
    expect(copy.rows.map((r) => r.address)).toEqual(recorded.states.map((s) => s.address));
    expect(copy.cohortSize).toBe(80);
  });

  it('keeps every open position once, with exactly what Hyperliquid gave', () => {
    let expected = 0;
    recorded.states.forEach((s, i) => {
      const open = s.state.assetPositions.map((e) => e.position).filter((p) => Number(p.szi) !== 0 && Number(p.positionValue) > 0);
      expected += open.length;
      const got = copy.rows[i].positions;
      expect(got).toHaveLength(open.length);
      open.forEach((p, j) => {
        expect(got[j]).toEqual({
          coin: p.coin,
          side: Number(p.szi) > 0 ? 'long' : 'short',
          size: Math.abs(Number(p.szi)),
          value: Number(p.positionValue),
          entryPx: Number(p.entryPx),
          leverage: { type: p.leverage.type, value: p.leverage.value },
          unrealizedPnl: Number(p.unrealizedPnl),
          liquidationPx: p.liquidationPx === null ? null : Number(p.liquidationPx),
          marginUsed: Number(p.marginUsed),
        });
      });
    });
    expect(expected).toBeGreaterThan(500);
  });

  it('keeps a member without a position as an empty row; a member time is the state time', () => {
    const empty = positionsCopy(1000, 1, [{ pick: { address: '0xa' }, state: { assetPositions: [] } }]);
    expect(empty.rows).toEqual([{ address: '0xa', readAt: 1000, positions: [] }]);
    expect(copy.rows[0].readAt).toBe(recorded.states[0].state.time);
  });

  it('has real positions without a liquidation price, and never turns one into 0', () => {
    const none = copy.rows.flatMap((r) => r.positions).filter((p) => p.liquidationPx === null);
    expect(none.length).toBeGreaterThan(0);
    expect(copy.rows.flatMap((r) => r.positions).every((p) => p.liquidationPx === null || p.liquidationPx > 0)).toBe(true);
  });
});

describe('one position', () => {
  const base = { coin: 'BTC', szi: '-2', positionValue: '100', leverage: { type: 'isolated', value: 5 } };
  it('a liquidation price of 0, or an absent one, is null', () => {
    expect(positionCopy({ ...base, liquidationPx: '0' })?.liquidationPx).toBeNull();
    expect(positionCopy({ ...base, liquidationPx: null })?.liquidationPx).toBeNull();
    expect(positionCopy({ ...base })?.liquidationPx).toBeNull();
    expect(positionCopy({ ...base, liquidationPx: '55.5' })?.liquidationPx).toBe(55.5);
  });
  it('is not open without a size or a value, and is dropped without a named leverage', () => {
    expect(positionCopy({ ...base, szi: '0' })).toBeNull();
    expect(positionCopy({ ...base, positionValue: '0' })).toBeNull();
    expect(positionCopy({ ...base, leverage: null })).toBeNull();
    expect(positionCopy({ ...base, leverage: { type: 'weird', value: 3 } })).toBeNull();
  });
  it('reads the side from the sign and the size as an absolute', () => {
    expect(positionCopy(base)).toMatchObject({ side: 'short', size: 2, value: 100 });
  });
});
