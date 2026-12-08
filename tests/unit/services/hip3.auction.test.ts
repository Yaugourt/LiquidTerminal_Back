import {
  HIP3_AUCTION_FLOOR_HYPE,
  HIP3_AUCTION_FORMULA_TOLERANCE_HYPE,
  HIP3_AUCTION_HISTORY_CATCH_UPS,
  HIP3_AUCTION_HISTORY_CATCH_UP_MS,
  HIP3_AUCTION_HISTORY_LIMIT,
  HIP3_AUCTION_HISTORY_SAFETY_MS,
  HIP3_AUCTION_HISTORY_STALE_AFTER_MS,
  HIP3_AUCTION_STALE_AFTER_MS,
} from '../../../src/constants/hip3';
import {
  auctionCurrentSchema,
  auctionHistoryCopySchema,
  auctionHistoryDataSchema,
  auctionRibbonSchema,
  registrationCausesSchema,
  registrationsByDexSchema,
  type AuctionCopy,
} from '../../../src/contracts/hip3/auctions';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import {
  auctionCurrentBlock,
  auctionHistoryBlock,
  auctionHistoryStats,
  auctionPriceAt,
  auctionRibbonBlock,
  auctionSlotOf,
  buildAuctionHistory,
  checkAuctionFormula,
  historyDue,
  historyHasPreviousSlot,
  lastClearedOf,
  nextStartPriceHype,
  parseAuctionHistoryRow,
  parseAuctionState,
  pastRowsOf,
  registrationCausesBlock,
  registrationsByDexBlock,
  takenAfterSeconds,
} from '../../../src/services/hip3/hip3.auction';
import {
  RAW_HISTORY,
  RECORDED_HISTORY,
  RECORDED_HISTORY_AT,
  RECORDED_PROVIDER_CURRENT,
  RECORDED_PROVIDER_CURRENT_AT,
  RECORDED_STATE,
  RECORDED_STATE_AT,
  recordedAuctionCopy,
  type RawHistoryRow,
} from '../../fixtures/hip3/auction-inputs';
import { RAW_ROWS, RECORDED_FEED_AT, recordedView } from '../../fixtures/hip3/registrations-inputs';

const state = (patch: Record<string, unknown> = {}): unknown => ({ ...(RECORDED_STATE as Record<string, unknown>), ...patch });
const parsed = (patch: Record<string, unknown> = {}) => parseAuctionState(state(patch)) as NonNullable<ReturnType<typeof parseAuctionState>>;
const copyWith = (patch: Partial<AuctionCopy>): AuctionCopy => ({ ...recordedAuctionCopy(), ...patch });
const SLOT_START_MS = 1_796_536_800_000;
const SLOT_END_MS = SLOT_START_MS + 111_600_000;

describe('the price rule, against the recorded reads', () => {
  const slot = auctionSlotOf(parsed());

  it('puts the recorded slot where the recording says: 2026-12-06 06:00 UTC for 31 hours, from 1,000 to the 500 floor', () => {
    expect(slot).toEqual({ startsAt: Date.UTC(2026, 11, 6, 6, 0, 0), endsAt: Date.UTC(2026, 11, 7, 13, 0, 0), durationS: 111_600, startGasHype: 1000, floorHype: 500 });
    expect(HIP3_AUCTION_FLOOR_HYPE).toBe(500);
  });

  it("agrees with Hyperliquid's own price at the recorded moment (02:17:20 UTC) within 0.01, by a second, independent calculation", () => {
    // The calculation of the test: the price is the floor plus the part of the gap that is left to fall.
    const left = (Date.UTC(2026, 11, 7, 13, 0, 0) - RECORDED_STATE_AT) / 1000;
    const independent = 500 + 500 * (left / 111_600);
    const hl = Number((RECORDED_STATE as { currentGas: string }).currentGas);
    expect(hl).toBeCloseTo(672.759189, 6);
    expect(Math.abs(independent - hl)).toBeLessThan(0.01);
    expect(auctionPriceAt(slot, RECORDED_STATE_AT)).toBeCloseTo(independent, 9);
    expect(Math.abs(auctionPriceAt(slot, RECORDED_STATE_AT) - hl)).toBeLessThan(0.01);
  });

  it("agrees with the data indexer's own current price two minutes later (02:19:25 UTC) within the guard's tolerance, but not to the cent: its figure runs about 5 seconds behind", () => {
    // 0.024 HYPE apart on the recording, that is about 5.4 seconds of the fall: the indexer's figure is its own sample, not a second measure of the rule.
    const seen = (RECORDED_PROVIDER_CURRENT as { current_gas: number }).current_gas;
    const gap = Math.abs(auctionPriceAt(slot, RECORDED_PROVIDER_CURRENT_AT) - seen);
    expect(gap).toBeLessThan(HIP3_AUCTION_FORMULA_TOLERANCE_HYPE);
    expect(gap).toBeGreaterThan(0.01);
  });

  it('is the start price at the start of the slot, the floor at its end, and clamped outside', () => {
    expect(auctionPriceAt(slot, SLOT_START_MS)).toBe(1000);
    expect(auctionPriceAt(slot, SLOT_END_MS)).toBe(500);
    expect(auctionPriceAt(slot, SLOT_START_MS + 111_600_000 / 2)).toBe(750);
    // After the end the rule says the floor, before the start the start price: a caller that cares checks the clock itself.
    expect(auctionPriceAt(slot, SLOT_END_MS + 3_600_000)).toBe(500);
    expect(auctionPriceAt(slot, SLOT_START_MS - 3_600_000)).toBe(1000);
  });

  it('never rises: a slot that starts at the floor stays there, and one that would start under it stays at its start', () => {
    expect(auctionPriceAt({ ...slot, startGasHype: 500 }, SLOT_START_MS + 50_000_000)).toBe(500);
    expect(auctionPriceAt({ ...slot, startGasHype: 400 }, SLOT_END_MS)).toBe(400);
  });

  it('falls 0.0045 HYPE a second, which is what the tolerance of the guard is counted in', () => {
    const perSecond = auctionPriceAt(slot, SLOT_START_MS) - auctionPriceAt(slot, SLOT_START_MS + 1000);
    expect(perSecond).toBeCloseTo(0.00448, 5);
    expect(HIP3_AUCTION_FORMULA_TOLERANCE_HYPE / perSecond).toBeGreaterThan(10);
  });
});

describe('the guard against the rule drifting from the source', () => {
  const slot = auctionSlotOf(parsed());

  it('does not flag the recorded read: the two differ by about a thousandth of a HYPE', () => {
    const check = checkAuctionFormula(slot, 672.75918906, RECORDED_STATE_AT);
    expect(check.flagged).toBe(false);
    expect(Math.abs(check.gapHype as number)).toBeLessThan(0.01);
    expect(check.computedHype).toBeCloseTo(672.76, 2);
  });

  it('flags a gap over the tolerance, either way, and gives the signed gap (computed minus the source)', () => {
    const above = checkAuctionFormula(slot, 672.76 - 0.06, RECORDED_STATE_AT);
    expect(above.flagged).toBe(true);
    expect(above.gapHype).toBeCloseTo(0.06, 2);
    const below = checkAuctionFormula(slot, 672.76 + 0.06, RECORDED_STATE_AT);
    expect(below.flagged).toBe(true);
    expect(below.gapHype).toBeCloseTo(-0.06, 2);
    expect(checkAuctionFormula(slot, 672.76 + 0.04, RECORDED_STATE_AT).flagged).toBe(false);
  });

  it('has nothing to compare when the source gives no price: not flagged, no gap', () => {
    expect(checkAuctionFormula(slot, null, RECORDED_STATE_AT)).toMatchObject({ hlHype: null, gapHype: null, flagged: false });
  });
});

describe('the rule of the next start, on the 19 consecutive pairs of the recorded history', () => {
  // The history is newest first; each pair is (the slot before, the slot after).
  const pairs = RAW_HISTORY.slice(0, -1).map((after, i) => ({ before: RAW_HISTORY[i + 1], after }));

  it('has 19 pairs, each 31 hours apart', () => {
    expect(pairs).toHaveLength(19);
    for (const { before, after } of pairs) expect(Number(after.auction_id) - Number(before.auction_id)).toBe(111_600);
  });

  it('starts the slot after twice the cleared price of a closed one, and at 500 after an expired one, on all 19', () => {
    let held = 0;
    for (const { before, after } of pairs) {
      // The test's own rule, written without the code under test.
      const expected = before.status === 'closed' ? before.cleared_px * 2 : 500;
      expect(Math.abs(after.start_px - expected)).toBeLessThan(1e-6);
      held += 1;
    }
    expect(held).toBe(19);
  });

  it('is what nextStartPriceHype computes on those pairs', () => {
    for (const { before, after } of pairs) {
      const row = parseAuctionHistoryRow(before) as NonNullable<ReturnType<typeof parseAuctionHistoryRow>>;
      expect(nextStartPriceHype(row.status, row.clearedPriceHype)).toBeCloseTo(after.start_px, 6);
    }
  });

  it('has no price to start from when a closed slot has no cleared price', () => {
    expect(nextStartPriceHype('closed', null)).toBeNull();
    expect(nextStartPriceHype('expired', null)).toBe(500);
  });
});

describe('the time a taker came, worked out from the price', () => {
  it('is the share of the fall that was done times the duration, for a slot that does not start at the floor', () => {
    const row = RAW_HISTORY.find((entry) => entry.auction_id === '1796202000') as RawHistoryRow;
    const share = (row.start_px - row.cleared_px) / (row.start_px - 500);
    expect(takenAfterSeconds(row.start_px, row.cleared_px, 111_600)).toBe(Math.round(share * 111_600));
    expect(takenAfterSeconds(1000, 750, 111_600)).toBe(55_800);
  });

  it('is null for the 4 recorded slots that start at the floor (they do not fall), and for figures no straight line gives', () => {
    const atFloor = RAW_HISTORY.filter((entry) => entry.start_px <= 500);
    expect(atFloor).toHaveLength(4);
    for (const row of atFloor) expect(takenAfterSeconds(row.start_px, row.cleared_px, row.duration_seconds)).toBeNull();
    expect(takenAfterSeconds(1000, 1200, 111_600)).toBeNull();
    expect(takenAfterSeconds(1000, 400, 111_600)).toBeNull();
  });
});

describe('the state of Hyperliquid', () => {
  it('parses the recorded answer: the amounts are strings, the end price is null while the slot is open', () => {
    expect(parseAuctionState(RECORDED_STATE)).toEqual({ startTimeSeconds: 1_796_536_800, durationSeconds: 111_600, startGasHype: 1000, currentGasHype: 672.75918906, endGasHype: null });
  });

  it('accepts numbers as well as strings, a missing current price, and an end price when one is given', () => {
    expect(parsed({ startGas: 1000, currentGas: 700 })).toMatchObject({ startGasHype: 1000, currentGasHype: 700 });
    expect(parsed({ currentGas: null }).currentGasHype).toBeNull();
    expect(parsed({ endGas: '812.5' }).endGasHype).toBe(812.5);
  });

  it('refuses what is not the recorded shape, so that the loop keeps its last copy instead of a guess', () => {
    for (const bad of [null, [], 'x', {}, state({ startTimeSeconds: null }), state({ startTimeSeconds: 1.5 }), state({ durationSeconds: 0 }), state({ durationSeconds: -1 }), state({ startGas: '0' }), state({ startGas: 'abc' }), state({ startGas: undefined })]) {
      expect(parseAuctionState(bad)).toBeNull();
    }
  });
});

describe('the history of the data indexer', () => {
  it('reads the 20 recorded rows: 16 closed, 4 expired, newest first, the winner known on 5', () => {
    const copy = buildAuctionHistory(RECORDED_HISTORY, RECORDED_HISTORY_AT, 1_796_536_800, 0);
    expect(auctionHistoryCopySchema.parse(copy)).toEqual(copy);
    expect(copy.rows).toHaveLength(20);
    expect(copy.feedRows).toBe(20);
    expect(copy.unreadRows).toBe(0);
    expect(copy.rows.filter((row) => row.status === 'closed')).toHaveLength(16);
    expect(copy.rows.filter((row) => row.status === 'expired')).toHaveLength(4);
    expect(copy.rows.filter((row) => row.winner !== null)).toHaveLength(5);
    expect(copy.rows.filter((row) => row.market !== null)).toHaveLength(5);
    expect(copy.rows.map((row) => row.startedAt)).toEqual([...copy.rows.map((row) => row.startedAt)].sort((a, b) => b - a));
  });

  it('turns the times into milliseconds: the start is `auction_id`, the end is `time` read as UTC, 31 hours later', () => {
    const newest = buildAuctionHistory(RECORDED_HISTORY, RECORDED_HISTORY_AT, 0, 0).rows[0];
    expect(newest.startedAt).toBe(Date.UTC(2026, 11, 4, 23, 0, 0));
    expect(newest.endedAt).toBe(Date.UTC(2026, 11, 6, 6, 0, 0));
    expect(newest.endedAt - newest.startedAt).toBe(111_600_000);
  });

  it('never gives a price to an expired slot, whatever the source writes in its own field', () => {
    const expired = buildAuctionHistory(RECORDED_HISTORY, RECORDED_HISTORY_AT, 0, 0).rows.filter((row) => row.status === 'expired');
    expect(expired.every((row) => row.clearedPriceHype === null)).toBe(true);
    expect(RAW_HISTORY.filter((row) => row.status === 'expired').every((row) => row.cleared_px === 0)).toBe(true);
    expect(parseAuctionHistoryRow({ ...RAW_HISTORY[1], cleared_px: 123 })?.clearedPriceHype).toBeNull();
  });

  it('keeps the winner whole and in lower case, and null when the source writes an empty string', () => {
    const rows = buildAuctionHistory(RECORDED_HISTORY, RECORDED_HISTORY_AT, 0, 0).rows;
    expect(rows.find((row) => row.market === 'para:VAR')?.winner).toBe('0x8888888c43cbb7e1c4132542e46831bffd866ed3');
    expect(parseAuctionHistoryRow({ ...RAW_HISTORY[3], winner: '0xABCDEF' })?.winner).toBe('0xabcdef');
    expect(rows.filter((row) => row.status === 'closed' && row.winner === null)).toHaveLength(11);
  });

  it('counts a row it cannot read instead of showing it: a bad status, a missing price, a closed slot with no price, a time that is not the start plus the duration', () => {
    const base = RAW_HISTORY[0];
    const bad = [
      { ...base, status: 'open' },
      { ...base, start_px: 0 },
      { ...base, start_px: 'x' },
      { ...base, cleared_px: 0 },
      { ...base, auction_id: 'abc' },
      { ...base, time: '2026-12-06T07:00:00' },
      { ...base, time: 'soon' },
      { ...base, duration_seconds: 0 },
      null,
      'text',
    ];
    const copy = buildAuctionHistory([...RECORDED_HISTORY, ...bad], RECORDED_HISTORY_AT, 0, 0);
    expect(copy.rows).toHaveLength(20);
    expect(copy.unreadRows).toBe(bad.length);
    expect(copy.feedRows).toBe(20 + bad.length);
  });

  it('accepts the slot start as a number as well as a string, and a time with an explicit zone', () => {
    expect(parseAuctionHistoryRow({ ...RAW_HISTORY[0], auction_id: 1_796_425_200 })?.startedAt).toBe(1_796_425_200_000);
    expect(parseAuctionHistoryRow({ ...RAW_HISTORY[0], time: '2026-12-06T06:00:00Z' })?.endedAt).toBe(Date.UTC(2026, 11, 6, 6, 0, 0));
  });

  it('keeps one row a slot, and at most the size that was asked for', () => {
    expect(buildAuctionHistory([...RECORDED_HISTORY, RAW_HISTORY[0]], 0, 0, 0).rows).toHaveLength(20);
    const many = Array.from({ length: 130 }, (_, i) => {
      const start = 1_700_000_000 + i * 111_600;
      return { time: new Date((start + 111_600) * 1000).toISOString().slice(0, 19), auction_id: String(start), start_px: 1000, cleared_px: 600, winner: '', coin: '', status: 'closed', duration_seconds: 111_600 };
    });
    const copy = buildAuctionHistory(many, 0, 0, 0);
    expect(copy.rows).toHaveLength(HIP3_AUCTION_HISTORY_LIMIT);
    expect(copy.rows[0].startedAt).toBe((1_700_000_000 + 129 * 111_600) * 1000);
  });

  it('fails, so that the previous history stands, when the answer is not a list or holds nothing it can read', () => {
    expect(() => buildAuctionHistory({ data: [] }, 0, 0, 0)).toThrow('not a list');
    expect(() => buildAuctionHistory([], 0, 0, 0)).toThrow('no row');
    expect(() => buildAuctionHistory([null, { status: 'closed' }], 0, 0, 0)).toThrow('no row');
  });
});

describe('the figures over the past slots', () => {
  const rows = pastRowsOf(buildAuctionHistory(RECORDED_HISTORY, RECORDED_HISTORY_AT, 0, 0).rows);

  it('counts 16 closed and 4 expired, with a median and a highest worked out again from the raw rows', () => {
    const cleared = RAW_HISTORY.filter((row) => row.status === 'closed').map((row) => row.cleared_px).sort((a, b) => a - b);
    const median = (cleared[7] + cleared[8]) / 2;
    const stats = auctionHistoryStats(rows);
    expect(stats.closed).toBe(16);
    expect(stats.expired).toBe(4);
    expect(stats.medianClearedHype).toBeCloseTo(median, 9);
    expect(stats.highestCleared?.priceHype).toBe(cleared[15]);
    const highest = RAW_HISTORY.find((row) => row.cleared_px === cleared[15]) as RawHistoryRow;
    expect(stats.highestCleared?.endedAt).toBe(Date.parse(`${highest.time}Z`));
  });

  it('gives the median time a taker came over the slots that have one (12 of the 16: 4 start at the floor)', () => {
    const waits = RAW_HISTORY.filter((row) => row.status === 'closed' && row.start_px > 500)
      .map((row) => Math.round(((row.start_px - row.cleared_px) / (row.start_px - 500)) * row.duration_seconds))
      .sort((a, b) => a - b);
    expect(waits).toHaveLength(12);
    expect(auctionHistoryStats(rows).medianTakenAfterS).toBe(Math.round((waits[5] + waits[6]) / 2));
    expect(rows.every((row) => row.takenAfterEstimated === true)).toBe(true);
    expect(rows.filter((row) => row.takenAfterS !== null)).toHaveLength(12);
  });

  it('has nothing to say about an empty list', () => {
    expect(auctionHistoryStats([])).toEqual({ closed: 0, expired: 0, medianClearedHype: null, highestCleared: null, medianTakenAfterS: null });
  });

  it('knows the latest slot that found a taker, skipping an expired one', () => {
    const newestClosed = RAW_HISTORY.find((row) => row.status === 'closed') as RawHistoryRow;
    expect(lastClearedOf(buildAuctionHistory(RECORDED_HISTORY, RECORDED_HISTORY_AT, 0, 0))).toEqual({ priceHype: newestClosed.cleared_px, endedAt: Date.parse(`${newestClosed.time}Z`) });
    const onlyExpired = buildAuctionHistory(RAW_HISTORY.filter((row) => row.status === 'expired'), 0, 0, 0);
    expect(lastClearedOf(onlyExpired)).toBeNull();
    expect(lastClearedOf(null)).toBeNull();
  });
});

describe('when the history is read again', () => {
  const copy = recordedAuctionCopy();
  const history = copy.history as NonNullable<AuctionCopy['history']>;
  const START = 1_796_536_800;
  const at = RECORDED_HISTORY_AT;
  const due = (h: typeof history | null, start: number, now: number): boolean => historyDue(h, start, now, HIP3_AUCTION_HISTORY_CATCH_UP_MS);

  it('is due with no copy at all', () => {
    expect(due(null, START, at)).toBe(true);
  });

  it('is not due while the slot is the same, the newest row ends where it starts, and the safety interval has not passed', () => {
    expect(historyHasPreviousSlot(history, START)).toBe(true);
    expect(due(history, START, at + 60_000)).toBe(false);
    expect(due(history, START, at + HIP3_AUCTION_HISTORY_SAFETY_MS - 1)).toBe(false);
  });

  it('is due when a new slot began, and when the safety interval has passed', () => {
    expect(due(history, START + 111_600, at + 60_000)).toBe(true);
    expect(due(history, START, at + HIP3_AUCTION_HISTORY_SAFETY_MS)).toBe(true);
  });

  it('catches up every 15 minutes, 8 times at most, when the slot that just ended is not listed yet', () => {
    const lagging = { ...history, forSlotStart: START + 111_600, rows: history.rows };
    expect(historyHasPreviousSlot(lagging, START + 111_600)).toBe(false);
    expect(due(lagging, START + 111_600, at + HIP3_AUCTION_HISTORY_CATCH_UP_MS - 1)).toBe(false);
    expect(due(lagging, START + 111_600, at + HIP3_AUCTION_HISTORY_CATCH_UP_MS)).toBe(true);
    expect(due({ ...lagging, catchUps: HIP3_AUCTION_HISTORY_CATCH_UPS - 1 }, START + 111_600, at + HIP3_AUCTION_HISTORY_CATCH_UP_MS)).toBe(true);
    expect(due({ ...lagging, catchUps: HIP3_AUCTION_HISTORY_CATCH_UPS }, START + 111_600, at + HIP3_AUCTION_HISTORY_CATCH_UP_MS)).toBe(false);
    // The safety interval still reads it after the catch-ups are used up.
    expect(due({ ...lagging, catchUps: HIP3_AUCTION_HISTORY_CATCH_UPS }, START + 111_600, at + HIP3_AUCTION_HISTORY_SAFETY_MS)).toBe(true);
  });
});

describe('the current block', () => {
  const read = RECORDED_STATE_AT;

  it('is `ok` on the recorded read and gives the price of the rule at that moment, the source price next to it, and the next start', () => {
    const block = auctionCurrentBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: read + 10_000 });
    expect(block).toMatchObject({ status: 'ok', readAt: read, source: ['hyperliquid'], reasons: [] });
    const data = auctionCurrentSchema.parse(block.data);
    expect(data.slot).toEqual({ startsAt: SLOT_START_MS, endsAt: SLOT_END_MS, durationS: 111_600, startGasHype: 1000, floorHype: 500 });
    expect(data.status).toBe('open');
    expect(data.priceAtReadHype).toBeCloseTo(672.76, 2);
    expect(data.hlCurrentGasHype).toBeCloseTo(672.759189, 6);
    expect(Math.abs(data.formulaGapHype as number)).toBeLessThan(0.01);
    expect(data.endGasHype).toBeNull();
    expect(data.timeLeftAtReadS).toBe(Math.floor((SLOT_END_MS - read) / 1000));
    expect(data.cleared).toBeNull();
    expect(data.next.startsAt).toBe(SLOT_END_MS);
    expect(data.next.startIfExpiredHype).toBe(500);
    expect(data.next.startIfTakenAtReadHype).toBeCloseTo((data.priceAtReadHype as number) * 2, 9);
    expect(data.next.startHype).toBeNull();
    // The latest slot that found a taker is the one that began at the floor and cleared at 500.
    expect(data.lastCleared).toEqual({ priceHype: 500, endedAt: Date.UTC(2026, 11, 6, 6, 0, 0) });
  });

  it('does not move with the clock while the slot runs: the price is the price at the read', () => {
    const early = auctionCurrentBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: read + 1_000 }).data;
    const later = auctionCurrentBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: read + 100_000 }).data;
    expect(later).toEqual(early);
  });

  it('is `unavailable` with no copy, with the reason', () => {
    expect(auctionCurrentBlock({ copy: null, historyEnabled: true, now: read })).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.AUCTION_NO_COPY], data: null });
  });

  it('is `stale` after three reads (6 minutes), with the figures of the read it has', () => {
    const justUnder = auctionCurrentBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: read + HIP3_AUCTION_STALE_AFTER_MS });
    expect(justUnder.status).toBe('ok');
    const block = auctionCurrentBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: read + HIP3_AUCTION_STALE_AFTER_MS + 1 });
    expect(block).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.AUCTION_STALE] });
    expect(block.data?.priceAtReadHype).toBeCloseTo(672.76, 2);
    expect(block.data?.status).toBe('open');
  });

  it("switches to Hyperliquid's number when the rule and the source disagree by more than the tolerance, and says so", () => {
    const copy = copyWith({ state: parsed({ currentGas: '700.0' }) });
    const block = auctionCurrentBlock({ copy, historyEnabled: true, now: read });
    expect(block.status).toBe('partial');
    expect(block.reasons).toEqual([HIP3_REASON.AUCTION_FORMULA_GAP]);
    expect(block.data?.priceAtReadHype).toBe(700);
    expect(block.data?.hlCurrentGasHype).toBe(700);
    expect(block.data?.formulaGapHype).toBeCloseTo(672.76 - 700, 2);
    expect(block.data?.next.startIfTakenAtReadHype).toBe(1400);
  });

  it('computes the price itself when the source gives none, without a flag', () => {
    const block = auctionCurrentBlock({ copy: copyWith({ state: parsed({ currentGas: null }) }), historyEnabled: true, now: read });
    expect(block.status).toBe('ok');
    expect(block.data?.priceAtReadHype).toBeCloseTo(672.76, 2);
    expect(block.data?.formulaGapHype).toBeNull();
  });

  it('gives no price, and says the state is over, when Hyperliquid sets the end price: what it means has never been recorded', () => {
    const block = auctionCurrentBlock({ copy: copyWith({ state: parsed({ endGas: '640.5' }) }), historyEnabled: true, now: read + 1_000 });
    expect(block.status).toBe('partial');
    expect(block.reasons).toEqual([HIP3_REASON.AUCTION_STATE_ENDED]);
    expect(block.data).toMatchObject({ status: 'ended_unknown', priceAtReadHype: null, endGasHype: 640.5, hlCurrentGasHype: 672.75918906 });
    expect(block.data?.next.startIfTakenAtReadHype).toBeNull();
    expect(block.data?.next.startHype).toBeNull();
    expect(block.data?.cleared).toBeNull();
  });

  it('gives no price either when the read itself was made after the end of the slot', () => {
    const block = auctionCurrentBlock({ copy: copyWith({ readAt: SLOT_END_MS + 30_000 }), historyEnabled: true, now: SLOT_END_MS + 40_000 });
    expect(block.reasons).toContain(HIP3_REASON.AUCTION_STATE_ENDED);
    expect(block.data).toMatchObject({ status: 'ended_unknown', priceAtReadHype: null, timeLeftAtReadS: 0 });
  });

  it('keeps the price of the read but says the slot is over once the clock passes its end and the next slot is not read yet', () => {
    const copy = copyWith({ readAt: SLOT_END_MS - 60_000, state: parsed({ currentGas: null }) });
    const before = auctionCurrentBlock({ copy, historyEnabled: true, now: SLOT_END_MS - 1 });
    expect(before.data?.status).toBe('open');
    expect(before.status).toBe('ok');
    const after = auctionCurrentBlock({ copy, historyEnabled: true, now: SLOT_END_MS });
    expect(after.status).toBe('partial');
    expect(after.reasons).toEqual([HIP3_REASON.AUCTION_SLOT_ENDED_UNREAD]);
    expect(after.data?.status).toBe('ended_unknown');
    expect(after.data?.priceAtReadHype).not.toBeNull();
    expect(after.data?.timeLeftAtReadS).toBe(60);
  });

  it('takes the outcome of the slot from the history when it has a row for it, and applies the rule of the next start to it', () => {
    const copy = recordedAuctionCopy();
    const rows = (copy.history as NonNullable<AuctionCopy['history']>).rows;
    const closed = { startedAt: SLOT_START_MS, endedAt: SLOT_END_MS, durationS: 111_600, startPriceHype: 1000, status: 'closed' as const, clearedPriceHype: 640, winner: null, market: null };
    const block = auctionCurrentBlock({ copy: { ...copy, history: { ...(copy.history as NonNullable<AuctionCopy['history']>), rows: [closed, ...rows] } }, historyEnabled: true, now: read + 5_000 });
    expect(block.data?.status).toBe('closed');
    expect(block.data?.cleared).toEqual({ priceHype: 640, takenAfterS: Math.round(((1000 - 640) / 500) * 111_600), takenAfterEstimated: true });
    expect(block.data?.next.startHype).toBe(1280);
    expect(block.data?.lastCleared).toEqual({ priceHype: 640, endedAt: SLOT_END_MS });
    const expired = { ...closed, status: 'expired' as const, clearedPriceHype: null };
    const none = auctionCurrentBlock({ copy: { ...copy, history: { ...(copy.history as NonNullable<AuctionCopy['history']>), rows: [expired, ...rows] } }, historyEnabled: true, now: read + 5_000 });
    expect(none.data).toMatchObject({ status: 'expired', cleared: null, next: { startHype: 500 } });
  });

  it('is not affected by the history: off, missing or unreadable, the status and the price stay, only `lastCleared` goes', () => {
    const withHistory = auctionCurrentBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: read });
    const off = auctionCurrentBlock({ copy: recordedAuctionCopy(), historyEnabled: false, now: read });
    const none = auctionCurrentBlock({ copy: copyWith({ history: null }), historyEnabled: true, now: read });
    for (const block of [off, none]) {
      expect(block.status).toBe('ok');
      expect(block.reasons).toEqual([]);
      expect(block.data?.priceAtReadHype).toBe(withHistory.data?.priceAtReadHype);
      expect(block.data?.lastCleared).toBeNull();
    }
  });
});

describe('the history block', () => {
  const read = RECORDED_HISTORY_AT;
  const input = (patch: Partial<{ copy: AuctionCopy | null; historyEnabled: boolean; now: number }> = {}) => ({ copy: recordedAuctionCopy(), historyEnabled: true, now: read + 60_000, ...patch });

  it('gives the newest slots first, as many as asked, with the figures over those slots', () => {
    const block = auctionHistoryBlock(input(), 20);
    expect(block).toMatchObject({ status: 'ok', readAt: read, source: ['hypedexer'], reasons: [] });
    const data = auctionHistoryDataSchema.parse(block.data);
    expect(data.rows).toHaveLength(20);
    expect(data.stats).toMatchObject({ closed: 16, expired: 4 });
    expect(data.unreadRows).toBe(0);
    const ten = auctionHistoryBlock(input(), 10).data;
    expect(ten?.rows).toHaveLength(10);
    expect(ten?.rows).toEqual(data.rows.slice(0, 10));
    expect((ten?.stats.closed ?? 0) + (ten?.stats.expired ?? 0)).toBe(10);
    // A copy that holds fewer slots than asked gives what it has.
    expect(auctionHistoryBlock(input(), 100).data?.rows).toHaveLength(20);
  });

  it('is `unavailable` with its own reason when the switch is off, and when there is no history yet', () => {
    expect(auctionHistoryBlock(input({ historyEnabled: false }), 20)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.AUCTION_HISTORY_OFF], data: null });
    const none = auctionHistoryBlock(input({ copy: copyWith({ history: null }) }), 20);
    expect(none).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.AUCTION_HISTORY_NO_COPY], data: null });
    expect(auctionHistoryBlock(input({ copy: null }), 20).reasons).toEqual([HIP3_REASON.AUCTION_HISTORY_NO_COPY]);
  });

  it('is `stale` after two safety intervals, and `partial` for unread rows or when the slot that just ended is not listed', () => {
    expect(auctionHistoryBlock(input({ now: read + HIP3_AUCTION_HISTORY_STALE_AFTER_MS }), 20).status).toBe('ok');
    expect(auctionHistoryBlock(input({ now: read + HIP3_AUCTION_HISTORY_STALE_AFTER_MS + 1 }), 20)).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.AUCTION_HISTORY_STALE] });
    const history = recordedAuctionCopy().history as NonNullable<AuctionCopy['history']>;
    const unread = auctionHistoryBlock(input({ copy: copyWith({ history: { ...history, unreadRows: 2 } }) }), 20);
    expect(unread).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.AUCTION_HISTORY_ROWS_UNREAD] });
    expect(unread.data?.unreadRows).toBe(2);
    const behind = copyWith({ state: parsed({ startTimeSeconds: 1_796_536_800 + 111_600 }) });
    expect(auctionHistoryBlock(input({ copy: behind }), 20)).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.AUCTION_HISTORY_BEHIND] });
  });
});

describe('the ribbon', () => {
  const now = RECORDED_FEED_AT;
  const view = recordedView();

  it('gathers the price and the clock, what the last slots cleared at and the registrations of 30 days, from three inputs', () => {
    const block = auctionRibbonBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now }, view, 20);
    expect(block.status).toBe('ok');
    const data = auctionRibbonSchema.parse(block.data);
    expect(data.priceAtReadHype).toBeCloseTo(672.76, 2);
    expect(data.timeLeftAtReadS).toBe(Math.floor((SLOT_END_MS - RECORDED_STATE_AT) / 1000));
    expect(data.lastCleared?.priceHype).toBe(500);
    expect(data.closed).toBe(16);
    expect(data.expired).toBe(4);
    expect(data.medianClearedHype).toBeGreaterThan(500);
    expect(data).toMatchObject({ registered30d: 1, failed30d: 1 });
    expect(block.source.sort()).toEqual(['hyperliquid', 'hypedexer', 'liquidterminal'].sort());
  });

  it('is `stale` when its oldest input is, as its worst input is', () => {
    expect(auctionRibbonBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: RECORDED_STATE_AT + HIP3_AUCTION_STALE_AFTER_MS + 1 }, recordedView(RECORDED_STATE_AT), 20).status).toBe('stale');
  });

  it('is `ok` when every input is young', () => {
    const young = auctionRibbonBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: RECORDED_STATE_AT + 60_000 }, recordedView(RECORDED_STATE_AT), 20);
    expect(young.status).toBe('ok');
  });

  it('is `partial`, with nulls in the cells whose input is missing, when one input has no copy', () => {
    const noRegistrations = auctionRibbonBlock({ copy: recordedAuctionCopy(), historyEnabled: true, now: RECORDED_STATE_AT + 60_000 }, null, 20);
    expect(noRegistrations.status).toBe('partial');
    expect(noRegistrations.reasons).toContain(HIP3_REASON.REGISTRATIONS_NO_COPY);
    expect(noRegistrations.data).toMatchObject({ registered30d: null, failed30d: null, closed: 16 });
    const historyOff = auctionRibbonBlock({ copy: recordedAuctionCopy(), historyEnabled: false, now: RECORDED_STATE_AT + 60_000 }, view, 20);
    expect(historyOff.reasons).toContain(HIP3_REASON.AUCTION_HISTORY_OFF);
    expect(historyOff.data).toMatchObject({ lastCleared: null, medianClearedHype: null, closed: null, expired: null });
    expect(historyOff.data?.priceAtReadHype).toBeCloseTo(672.76, 2);
    const noAuction = auctionRibbonBlock({ copy: null, historyEnabled: true, now }, view, 20);
    expect(noAuction.data).toMatchObject({ slot: null, priceAtReadHype: null, timeLeftAtReadS: null, closed: null, registered30d: 1 });
  });

  it('is `unavailable` when no input has a copy', () => {
    expect(auctionRibbonBlock({ copy: null, historyEnabled: false, now }, null, 20)).toMatchObject({ status: 'unavailable', data: null });
  });
});

describe('the registrations by DEX and by cause, recounted from the raw rows', () => {
  const view = recordedView();
  const now = RECORDED_FEED_AT + 60_000;

  /** The raw rows that registered a market, with the DEX the market name carries when it agrees with the `dex` field. */
  const rawOk = RAW_ROWS.filter((row) => row.action !== undefined && (row.error === null || row.error === undefined));
  const dexOf = (row: (typeof RAW_ROWS)[number]): string | null => {
    const request = row.action?.registerAsset;
    const prefix = request?.assetRequest.coin.includes(':') ? request.assetRequest.coin.split(':')[0].toLowerCase() : null;
    return request && request.dex.trim() !== '' && prefix === request.dex.trim().toLowerCase() ? prefix : null;
  };

  it('counts the 254 registered markets by DEX, the busiest first, with their share', () => {
    const block = registrationsByDexBlock(view, now, 'all');
    expect(block).toMatchObject({ status: 'ok', readAt: RECORDED_FEED_AT, source: ['liquidterminal'], reasons: [] });
    const data = registrationsByDexSchema.parse(block.data);
    expect(rawOk).toHaveLength(254);
    const expected = new Map<string | null, number>();
    for (const row of rawOk) expected.set(dexOf(row), (expected.get(dexOf(row)) ?? 0) + 1);
    expect(data.total).toBe(254);
    expect(data.rows.reduce((sum, row) => sum + row.registered, 0)).toBe(254);
    expect(new Map(data.rows.map((row) => [row.dex, row.registered]))).toEqual(expected);
    expect(data.rows[0].dex).toBe('xyz');
    expect(data.rows.map((row) => row.registered)).toEqual([...data.rows.map((row) => row.registered)].sort((a, b) => b - a));
    expect(data.rows.reduce((sum, row) => sum + row.share, 0)).toBeCloseTo(1, 9);
    expect(data.rows[0].share).toBeCloseTo(data.rows[0].registered / 254, 12);
    expect(data).toMatchObject({ window: 'all', startsAt: null, endsAt: null });
  });

  it('counts only the window, which ends at the digest read time, for 30 and 90 days', () => {
    const since30 = RECORDED_FEED_AT - 30 * 86_400_000;
    const since90 = RECORDED_FEED_AT - 90 * 86_400_000;
    const d30 = registrationsByDexBlock(view, now, '30d').data;
    const d90 = registrationsByDexBlock(view, now, '90d').data;
    expect(d30?.total).toBe(rawOk.filter((row) => row.time >= since30).length);
    expect(d90?.total).toBe(rawOk.filter((row) => row.time >= since90).length);
    expect(d30).toMatchObject({ window: '30d', startsAt: since30, endsAt: RECORDED_FEED_AT, total: 1 });
    expect(d90?.total).toBeGreaterThan(d30?.total ?? 0);
  });

  it('has no row and a share of nothing for a window with no registration', () => {
    const empty = registrationsByDexBlock(recordedView(RECORDED_FEED_AT + 400 * 86_400_000), RECORDED_FEED_AT + 400 * 86_400_000, '30d').data;
    expect(empty).toMatchObject({ total: 0, rows: [] });
  });

  it('counts the 43 failed attempts by cause (10 causes) and by group (19, 12, 5, 4, 3)', () => {
    const block = registrationCausesBlock(view, now, 'all');
    const data = registrationCausesSchema.parse(block.data);
    expect(data.failed).toBe(43);
    expect(data.causes.map((entry) => entry.count)).toEqual([10, 7, 6, 5, 5, 3, 3, 2, 1, 1]);
    expect(data.causes).toHaveLength(10);
    expect(data.groups.map((entry) => [entry.group, entry.count])).toEqual([['auction', 19], ['deployer', 12], ['stake', 5], ['account', 4], ['name', 3]]);
    expect(data.causes.reduce((sum, entry) => sum + entry.count, 0)).toBe(43);
    expect(data.causes[0]).toMatchObject({ cause: 'below_auction_price', group: 'auction' });
    expect(data.groups[0].share).toBeCloseTo(19 / 43, 12);
  });

  it('counts the failures of the window only', () => {
    expect(registrationCausesBlock(view, now, '30d').data).toMatchObject({ failed: 1, window: '30d', startsAt: RECORDED_FEED_AT - 30 * 86_400_000 });
  });

  it('is `unavailable` without the digest, `stale` when it is old, `partial` when the window reaches rows the digest dropped', () => {
    expect(registrationsByDexBlock(null, now, 'all')).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.REGISTRATIONS_NO_COPY], data: null });
    expect(registrationCausesBlock(null, now, '30d').status).toBe('unavailable');
    expect(registrationsByDexBlock(view, RECORDED_FEED_AT + 16 * 60_000, 'all').status).toBe('stale');
    const cut = { ...view, droppedRows: 5 };
    expect(registrationsByDexBlock(cut, now, 'all')).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.REGISTRATIONS_TRUNCATED] });
    // A window that stays inside the rows the digest kept is not truncated.
    expect(registrationsByDexBlock(cut, now, '30d').status).toBe('ok');
  });
});
