import { isDatedInTheFuture, planFutureRowRepair, type StoredLiquidation } from '../../../src/utils/liquidation-repair';

/** The four rows measured on production on 2026-12-06, ingested on their real day. */
const ROWS: Array<StoredLiquidation & { n: number; repairedMs: number; repairedMark: number }> = [
  { tid: 1, coin: 'xyz:CXMT', timeMs: 5355334101333, markPx: 19.857, fillPxVwap: 6.9498, ingestedAtMs: Date.parse('2026-07-27T00:16:09Z'), rawIsoTime: '2026-07-27T00:16:07', n: 3, repairedMs: 1785111367111, repairedMark: 6.619 },
  { tid: 2, coin: 'xyz:CXMT', timeMs: 5355350614551, markPx: 20.5662, fillPxVwap: 6.8451, ingestedAtMs: Date.parse('2026-07-27T01:47:53Z'), rawIsoTime: '2026-07-27T01:47:51', n: 3, repairedMs: 1785116871517, repairedMark: 6.8554 },
  { tid: 3, coin: 'ZEC', timeMs: 8907448856970, markPx: 2446.1, fillPxVwap: 491.65, ingestedAtMs: Date.parse('2026-06-15T02:16:13Z'), rawIsoTime: '2026-06-15T02:16:11', n: 5, repairedMs: 1781489771394, repairedMark: 489.22 },
  { tid: 4, coin: 'xyz:ARM', timeMs: 5344447327464, markPx: 1219.98, fillPxVwap: 407.93, ingestedAtMs: Date.parse('2026-06-15T00:14:04Z'), rawIsoTime: '2026-06-15T00:14:02', n: 3, repairedMs: 1781482442488, repairedMark: 406.66 },
];

describe('planFutureRowRepair', () => {
  describe.each(ROWS)('$coin tid $tid', ({ n, repairedMs, repairedMark, ...row }) => {
    it('is decided by the stored ISO time', () => {
      const plan = planFutureRowRepair(row);
      expect(plan).toMatchObject({ kind: 'repair', multiple: n, timeMs: repairedMs, decidedBy: 'iso-time' });
      expect(plan.kind === 'repair' && plan.markPx).toBeCloseTo(repairedMark, 6);
    });

    it('is decided by the ingestion date alone when the row holds no ISO time', () => {
      const plan = planFutureRowRepair({ ...row, rawIsoTime: null });
      expect(plan).toMatchObject({ kind: 'repair', multiple: n, timeMs: repairedMs, decidedBy: 'ingestion-date' });
    });
  });

  it('lets an ISO time that is itself in the future decide nothing: the ingestion date decides', () => {
    const { n, repairedMs, repairedMark: _mark, ...zec } = ROWS[2];
    const plan = planFutureRowRepair({ ...zec, rawIsoTime: '2252-01-01T00:00:00' });
    expect(plan).toMatchObject({ kind: 'repair', multiple: n, timeMs: repairedMs, decidedBy: 'ingestion-date' });
  });

  it('repairs a row from a backfill ingested months after its real day', () => {
    const { n, repairedMs, repairedMark: _mark, ...zec } = ROWS[2];
    const plan = planFutureRowRepair({ ...zec, rawIsoTime: null, ingestedAtMs: Date.parse('2026-09-20T03:00:00Z') });
    expect(plan).toMatchObject({ kind: 'repair', multiple: n, timeMs: repairedMs });
  });

  it('leaves an ambiguous row untouched and says which multiples fit', () => {
    const plan = planFutureRowRepair({
      tid: 9, coin: 'BTC', timeMs: 18_000_000_000_000, markPx: 800, fillPxVwap: 100, ingestedAtMs: 2_500_000_000_000, rawIsoTime: null,
    });
    expect(plan).toEqual({ kind: 'untouched', reason: 'ambiguous: 8, 9, 10 all fit' });
  });

  it('leaves untouched a row no multiple explains', () => {
    const plan = planFutureRowRepair({
      tid: 10, coin: 'BTC', timeMs: 1_790_000_000_000 * 40, markPx: 1, fillPxVwap: 1, ingestedAtMs: Date.parse('2026-09-24T00:00:00Z'), rawIsoTime: null,
    });
    expect(plan.kind).toBe('untouched');
  });

  it('leaves untouched a row whose ISO time agrees with no multiple', () => {
    const { n: _n, repairedMs: _ms, repairedMark: _mark, ...zec } = ROWS[2];
    const plan = planFutureRowRepair({ ...zec, rawIsoTime: '2026-06-14T02:16:11' });
    expect(plan.kind).toBe('untouched');
  });

  it('leaves the mark price alone when it does not come near the fill price once divided', () => {
    const { n, repairedMs, repairedMark: _mark, ...zec } = ROWS[2];
    const plan = planFutureRowRepair({ ...zec, fillPxVwap: 12 });
    expect(plan).toMatchObject({ kind: 'repair', multiple: n, timeMs: repairedMs, markPx: 2446.1 });
  });
});

describe('isDatedInTheFuture', () => {
  it('is true only past one day after ingestion', () => {
    const ingested = Date.parse('2026-06-15T00:00:00Z');
    expect(isDatedInTheFuture(ingested + 86_400_000, ingested)).toBe(false);
    expect(isDatedInTheFuture(ingested + 86_400_001, ingested)).toBe(true);
  });
});
