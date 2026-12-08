const mockWarn = jest.fn();
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { warn: (...args: unknown[]) => mockWarn(...args), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  FUTURE_TOLERANCE_MS,
  isDatedInFuture,
  markPxAfterMultiple,
  repairLiquidation,
  repairMultipliedFigures,
  type RepairableLiquidation,
} from '../../../src/utils/liquidation-time';

/** The time part of the repair, for the cases that only concern `time_ms`. */
const reliableLiquidationTimeMs = (time: unknown, timeMs: number): number =>
  repairMultipliedFigures(time, timeMs, 100, 100).timeMs;

describe('repairMultipliedFigures: time_ms', () => {
  // Real rows from HypeDexer (the ISO `time` is UTC without a zone designator).
  it('keeps a time_ms that agrees with the ISO time, milliseconds included', () => {
    expect(reliableLiquidationTimeMs('2026-09-24T09:14:46', 1790241286084)).toBe(1790241286084);
    expect(reliableLiquidationTimeMs('2026-09-24T09:14:46Z', 1790241286084)).toBe(1790241286084);
    expect(reliableLiquidationTimeMs('2026-09-24T11:14:46+02:00', 1790241286084)).toBe(1790241286084);
  });

  it('halves a doubled time_ms, keeping its milliseconds', () => {
    expect(reliableLiquidationTimeMs('2026-09-24T03:08:02', 3580438565358)).toBe(1790219282679);
    expect(reliableLiquidationTimeMs('2026-09-22T15:05:07', 3580179015240)).toBe(1790089507620);
  });

  it('falls back to the ISO time for any other disagreement', () => {
    expect(reliableLiquidationTimeMs('2026-09-24T03:08:02', 0)).toBe(1790219282000);
    expect(reliableLiquidationTimeMs('2026-09-24T03:08:02', Number.NaN)).toBe(1790219282000);
    expect(reliableLiquidationTimeMs('2026-09-24T03:08:02', 1790219282000 + 3_600_000)).toBe(1790219282000);
  });

  it('keeps time_ms when the ISO time is missing or unreadable', () => {
    expect(reliableLiquidationTimeMs(undefined, 1790241286084)).toBe(1790241286084);
    expect(reliableLiquidationTimeMs('', 1790241286084)).toBe(1790241286084);
    expect(reliableLiquidationTimeMs('not a date', 1790241286084)).toBe(1790241286084);
  });
});

/** The four rows measured on production on 2026-12-06, as they arrive. */
const ARRIVALS: Array<{ coin: string; time: string; timeMs: number; markPx: number; fill: number; n: number; repairedMs: number; repairedMark: number }> = [
  { coin: 'xyz:CXMT', time: '2026-07-27T00:16:07', timeMs: 5355334101333, markPx: 19.857, fill: 6.9498, n: 3, repairedMs: 1785111367111, repairedMark: 6.619 },
  { coin: 'xyz:CXMT', time: '2026-07-27T01:47:51', timeMs: 5355350614551, markPx: 20.5662, fill: 6.8451, n: 3, repairedMs: 1785116871517, repairedMark: 6.8554 },
  { coin: 'ZEC', time: '2026-06-15T02:16:11', timeMs: 8907448856970, markPx: 2446.1, fill: 491.65, n: 5, repairedMs: 1781489771394, repairedMark: 489.22 },
  { coin: 'xyz:ARM', time: '2026-06-15T00:14:02', timeMs: 5344447327464, markPx: 1219.98, fill: 407.93, n: 3, repairedMs: 1781482442488, repairedMark: 406.66 },
];

describe('repairMultipliedFigures: time and mark price together', () => {
  it.each(ARRIVALS)('repairs $coin multiplied by $n', ({ time, timeMs, markPx, fill, n, repairedMs, repairedMark }) => {
    const repaired = repairMultipliedFigures(time, timeMs, markPx, fill);
    expect(repaired.multiple).toBe(n);
    expect(repaired.timeMs).toBe(repairedMs);
    expect(repaired.markPx).toBeCloseTo(repairedMark, 6);
  });

  it('keeps a mark price that is already right next to the fill price', () => {
    const repaired = repairMultipliedFigures('2026-07-27T00:16:07', 5355334101333, 6.619, 6.9498);
    expect(repaired).toEqual({ timeMs: 1785111367111, markPx: 6.619, multiple: 3 });
  });

  it('leaves the mark price alone when the fill price is missing or unusable', () => {
    for (const fill of [null, 0, Number.NaN]) {
      expect(repairMultipliedFigures('2026-07-27T00:16:07', 5355334101333, 19.857, fill).markPx).toBe(19.857);
    }
  });

  it('leaves the mark price alone when dividing does not bring it near the fill price', () => {
    expect(repairMultipliedFigures('2026-07-27T00:16:07', 5355334101333, 19.857, 2).markPx).toBe(19.857);
  });

  it('does nothing without an ISO time', () => {
    expect(repairMultipliedFigures(undefined, 5355334101333, 19.857, 6.9498)).toEqual({
      timeMs: 5355334101333,
      markPx: 19.857,
      multiple: null,
    });
  });

  it('does not divide for a multiple beyond 10: the time falls back to the ISO time, the mark price stays', () => {
    const iso = Date.parse('2026-07-27T00:16:07Z');
    const repaired = repairMultipliedFigures('2026-07-27T00:16:07', iso * 11 + 5, 20 * 11, 20);
    expect(repaired).toEqual({ timeMs: iso, markPx: 220, multiple: null });
  });

  it('leaves a correct row untouched, mark price included', () => {
    expect(repairMultipliedFigures('2026-09-24T09:14:46', 1790241286084, 100, 101)).toEqual({
      timeMs: 1790241286084,
      markPx: 100,
      multiple: null,
    });
  });

  it('repairs a doubled row (N=2) and its mark price', () => {
    expect(repairMultipliedFigures('2026-09-24T03:08:02', 3580438565358, 200, 101)).toEqual({
      timeMs: 1790219282679,
      markPx: 100,
      multiple: 2,
    });
  });
});

describe('markPxAfterMultiple', () => {
  it('divides only when the divided value is within 10 % of the fill price and the undivided one is not', () => {
    expect(markPxAfterMultiple(300, 100, 3)).toBe(100);
    expect(markPxAfterMultiple(300, 120, 3)).toBe(300);
    expect(markPxAfterMultiple(105, 100, 3)).toBe(105);
  });
});

describe('repairLiquidation', () => {
  const row = (over: Partial<RepairableLiquidation> = {}): RepairableLiquidation => ({
    tid: 7,
    coin: 'ZEC',
    time: '2026-06-15T02:16:11',
    time_ms: 8907448856970,
    mark_px: 2446.1,
    fill_px_vwap: 491.65,
    ...over,
  });

  // The log throttle is module state: each test starts an hour after the previous one.
  let hour = 0;
  beforeEach(() => {
    mockWarn.mockClear();
    jest.useFakeTimers();
    jest.setSystemTime(Date.UTC(2026, 11, 6) + ++hour * 3_600_000);
  });
  afterEach(() => jest.useRealTimers());

  it('returns the very same object when nothing needs repair', () => {
    const ok = row({ time_ms: 1781489771394, mark_px: 489.22 });
    expect(repairLiquidation(ok)).toBe(ok);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('returns a repaired copy and keeps the other fields', () => {
    const input = row();
    const out = repairLiquidation(input);
    expect(out).toEqual({ ...input, time_ms: 1781489771394, mark_px: expect.closeTo(489.22, 6) });
    expect(input.time_ms).toBe(8907448856970);
  });

  it('logs the coin, tid and multiple, once a minute at most', () => {
    repairLiquidation(row());
    repairLiquidation(row({ tid: 8 }));
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(expect.any(String), { coin: 'ZEC', tid: 7, multiple: 5 });
    jest.setSystemTime(Date.now() + 61_000);
    repairLiquidation(row({ tid: 9 }));
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });
});

describe('isDatedInFuture', () => {
  const now = 1_800_000_000_000;

  it('tolerates a clock difference of a few minutes and refuses what lies beyond', () => {
    expect(isDatedInFuture(now, now)).toBe(false);
    expect(isDatedInFuture(now + FUTURE_TOLERANCE_MS, now)).toBe(false);
    expect(isDatedInFuture(now + FUTURE_TOLERANCE_MS + 1, now)).toBe(true);
  });

  it('refuses the years the provider\'s multiplied rows land in', () => {
    expect(isDatedInFuture(5_355_334_101_333, now)).toBe(true);
    expect(isDatedInFuture(8_907_448_856_970, now)).toBe(true);
  });

  it('never refuses a past time or a missing one', () => {
    expect(isDatedInFuture(now - 86_400_000, now)).toBe(false);
    expect(isDatedInFuture(Number.NaN, now)).toBe(false);
  });
});
