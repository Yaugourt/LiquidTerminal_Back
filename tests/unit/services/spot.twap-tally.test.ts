/** The spot part of the shared TWAP view, on the recorded source of 2026-12-07 and on made-up rows. */
import { SPOT_TWAP_ERRORS_PER_PAIR } from '../../../src/constants/spot';
import { twapViewSchema } from '../../../src/contracts/perps/twap';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import { buildTwapView, runningOrders } from '../../../src/services/perps/perps.twap';
import { errorReason, spotTwapTally } from '../../../src/services/spot/section/spot.twap-tally';
import { RECORDED, RECORDED_AT, recordedView } from '../../fixtures/perps/twap-perps-answers';

const HOUR = 3_600_000;
const isSpot = (row: IndexerTwap): boolean => row.coin.startsWith('@') || row.coin.includes('/');
const utc = (ms: number): string => new Date(ms).toISOString().replace('Z', '');

const row = (over: Partial<IndexerTwap> & Pick<IndexerTwap, 'twapId'>): IndexerTwap => ({
  status: 'activated', coin: '@107', user: '0xAB', side: 'B', sz: 10, executedSz: 0, executedNtl: 0, minutes: 60, reduceOnly: false, randomize: false,
  startTime: utc(RECORDED_AT - HOUR), updatedAt: utc(RECORDED_AT - HOUR), ...over,
});

const viewOf = (recent: IndexerTwap[], running: IndexerTwap[] = [], recentCut = false) =>
  buildTwapView({ recent, running, recentCut, runningCut: false, rowCap: 6_000, readAt: RECORDED_AT });

describe('the spot TWAPs of the shared view', () => {
  const spot = recordedView().spot!;

  it('tallies every spot TWAP of the window by pair and status, as a plain count of the rows does', () => {
    const rows = RECORDED.recent.filter((entry) => isSpot(entry) && Date.parse(`${entry.startTime}Z`) >= RECORDED_AT - 24 * HOUR);
    const tallied = spot.pairs.flatMap((pair) => pair.statuses);
    expect(rows.length).toBeGreaterThan(300);
    expect(tallied.reduce((sum, status) => sum + status.n, 0)).toBe(rows.length);
    expect(spot.pairs.map((pair) => pair.coin)).toEqual([...new Set(rows.map((entry) => entry.coin))].sort((a, b) => a.localeCompare(b)));

    const finished = rows.filter((entry) => entry.coin === '@107' && entry.status === 'finished');
    const tally = spot.pairs.find((pair) => pair.coin === '@107')!.statuses.find((status) => status.status === 'finished')!;
    expect(tally.n).toBe(finished.length);
    expect(tally.executedQuote).toBeCloseTo(finished.reduce((sum, entry) => sum + entry.executedNtl, 0), 6);
    expect(tally.sz).toBeCloseTo(finished.reduce((sum, entry) => sum + entry.sz, 0), 6);
    expect(tally.minutes).toBe(finished.reduce((sum, entry) => sum + entry.minutes, 0));
    expect(tally.users).toEqual([...new Set(finished.map((entry) => entry.user.toLowerCase()))].sort());
  });

  it('gives each order that ended in error with the reason the status words, newest first', () => {
    expect(spot.errors).toHaveLength(RECORDED.recent.filter((entry) => isSpot(entry) && entry.status.startsWith('error')).length);
    expect(new Set(spot.errors.map((error) => error.reason))).toEqual(new Set(['Insufficient spot balance']));
    expect(spot.errors.map((error) => error.startMs)).toEqual([...spot.errors.map((error) => error.startMs)].sort((a, b) => b - a));
    expect(spot.pairs.flatMap((pair) => pair.errorReasons).reduce((sum, reason) => sum + reason.n, 0)).toBe(spot.errors.length);
  });

  it('reads a reason only where the status words one', () => {
    expect(errorReason('error: Insufficient margin to place order.')).toBe('Insufficient margin to place order.');
    expect(errorReason('error')).toBeNull();
    expect(errorReason('error: ')).toBeNull();
    expect(errorReason(`error: ${'x'.repeat(500)}`)).toHaveLength(120);
  });

  it('keeps the newest errors of each pair, and counts them all', () => {
    const many = Array.from({ length: SPOT_TWAP_ERRORS_PER_PAIR + 7 }, (_, i) => row({ twapId: i + 1, status: 'error: x', startTime: utc(RECORDED_AT - HOUR + i * 1000) }));
    const other = row({ twapId: 900, coin: '@142', status: 'error: y', startTime: utc(RECORDED_AT - 2 * HOUR) });
    const made = viewOf([...many, other]).spot!;
    expect(made.errors.filter((error) => error.coin === '@107')).toHaveLength(SPOT_TWAP_ERRORS_PER_PAIR);
    expect(made.errors[0].twapId).toBe(many.length);
    expect(made.errors.filter((error) => error.coin === '@142')).toHaveLength(1);
    expect(made.pairs[0].statuses[0].n).toBe(many.length);
  });

  it('keeps apart the running spot orders the cut of the whole list left out, and no perpetual one', () => {
    const rows = [row({ twapId: 1 }), row({ twapId: 2, coin: 'BTC' }), row({ twapId: 3, coin: 'PURR/USDC' })];
    const all = runningOrders(rows, Number.POSITIVE_INFINITY).orders;
    const listed = all.filter((order) => order.twapId === 1);
    expect(spotTwapTally([], all, listed).olderOrders.map((order) => order.twapId)).toEqual([3]);
    expect(spot.olderOrders).toEqual([]);
  });

  it('counts only what started in the covered window, and no perpetual or outcome row', () => {
    const made = viewOf([row({ twapId: 1 }), row({ twapId: 2, startTime: utc(RECORDED_AT - 25 * HOUR) }), row({ twapId: 3, coin: 'BTC' }), row({ twapId: 4, coin: '#12' })]).spot!;
    expect(made.pairs.map((pair) => [pair.coin, pair.statuses.map((status) => status.n)])).toEqual([['@107', [1]]]);
  });

  it('is null on a copy written before it existed, which still parses', () => {
    const { spot: _spot, ...older } = recordedView();
    const parsed = twapViewSchema.parse(JSON.parse(JSON.stringify(older)));
    expect(parsed.spot).toBeNull();
    expect(parsed.orders).toHaveLength(recordedView().orders.length);
  });
});
