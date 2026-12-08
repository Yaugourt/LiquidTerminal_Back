/**
 * The hour convention of a paid funding rate and the planning of the tail reads: which hour a payment belongs to,
 * which markets are read and which hours of each, how an answer becomes rows. No I/O.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import {
  FUNDING_PAID_HIP3_HOT_MARKETS,
  FUNDING_PAID_HIP3_TAIL,
  FUNDING_PAID_NATIVE_TAIL,
  FUNDING_PAID_SETTLE_MS,
  FUNDING_PAID_SLOW_EVERY_HOURS,
} from '../../../src/constants/perps.funding-paid';
import { fundingSeriesFromRows } from '../../../src/services/perps/perps.series';
import { hourStartOf, paidHourOf } from '../../../src/services/perps/perps.market-hourly';
import {
  isDue,
  latestPaidHour,
  paidCandidates,
  paidRowsOf,
  parsePayments,
  slotOf,
  tailOf,
  tailWindow,
  type PaidCandidate,
} from '../../../src/services/perps/perps.funding-paid';
import { FIRST_PAYMENT_MS, FIRST_ROW_HOUR, HOUR_MS, RECORDED, marketsSnapshot } from '../../fixtures/perps/funding-paid-inputs';

const T = Date.UTC(2026, 11, 8, 6, 0, 0);

describe('the hour convention', () => {
  it('puts a payment stamped a few milliseconds after the hour in the row of the hour it ends', () => {
    expect(paidHourOf(T)).toBe(T - HOUR_MS);
    expect(paidHourOf(T + 39)).toBe(T - HOUR_MS);
    expect(paidHourOf(T + 147)).toBe(T - HOUR_MS);
    expect(paidHourOf(T + HOUR_MS - 1)).toBe(T - HOUR_MS);
    expect(paidHourOf(T + HOUR_MS)).toBe(T);
  });

  it('turns the first recorded payment (02:00:00.039) into the row 01:00', () => {
    expect(new Date(FIRST_PAYMENT_MS).toISOString()).toBe('2026-11-07T02:00:00.039Z');
    expect(new Date(paidHourOf(FIRST_PAYMENT_MS)).toISOString()).toBe('2026-11-07T01:00:00.000Z');
    expect(paidHourOf(FIRST_PAYMENT_MS)).toBe(FIRST_ROW_HOUR);
  });

  it('puts every one of the 60 recorded payments in a distinct row, one hour apart', () => {
    for (const market of Object.keys(RECORDED)) {
      const hours = RECORDED[market].map((payment) => paidHourOf(payment.time));
      expect(new Set(hours).size).toBe(hours.length);
      hours.slice(1).forEach((hour, index) => expect(hour - hours[index]).toBe(HOUR_MS));
    }
  });

  it('is one hour before the label the Overview series gives the same payment', () => {
    // The Overview labels a point by the hour of its payment (floor(T)); the table by the hour it covers.
    const payment = RECORDED.BTC[5];
    const line = fundingSeriesFromRows([payment], payment.time + 60_000, payment.time + 60_000);
    expect(line?.t0).toBe(hourStartOf(payment.time));
    expect(line?.t0).toBe(paidHourOf(payment.time) + HOUR_MS);
  });
});

describe('latestPaidHour', () => {
  it('is the row of the newest payment that has settled: a minute after its hour', () => {
    expect(latestPaidHour(T + FUNDING_PAID_SETTLE_MS)).toBe(T - HOUR_MS);
    expect(latestPaidHour(T + FUNDING_PAID_SETTLE_MS - 1)).toBe(T - 2 * HOUR_MS);
    expect(latestPaidHour(T + HOUR_MS - 1)).toBe(T - HOUR_MS);
  });
});

describe('tailWindow', () => {
  const latest = T - HOUR_MS;

  it('asks for the last `tail` hours of a market with nothing stored, as the payments of exactly those rows', () => {
    const window = tailWindow(null, latest, FUNDING_PAID_NATIVE_TAIL);
    expect(window).toEqual({
      firstHour: latest - 5 * HOUR_MS,
      lastHour: latest,
      startTime: latest - 4 * HOUR_MS,
      endTime: latest + 2 * HOUR_MS - 1,
    });
  });

  it('asks for the one hour a market is behind by, from the hour after its last paid one', () => {
    expect(tailWindow(latest - HOUR_MS, latest, FUNDING_PAID_NATIVE_TAIL)).toEqual({
      firstHour: latest,
      lastHour: latest,
      startTime: latest + HOUR_MS,
      endTime: latest + 2 * HOUR_MS - 1,
    });
  });

  it('asks for nothing when the market is up to date', () => {
    expect(tailWindow(latest, latest, FUNDING_PAID_NATIVE_TAIL)).toBeNull();
    expect(tailWindow(latest + HOUR_MS, latest, FUNDING_PAID_NATIVE_TAIL)).toBeNull();
  });

  it('never asks for more than the tail, oldest hours first: a gap is filled over the next passes', () => {
    const window = tailWindow(latest - 20 * HOUR_MS, latest, FUNDING_PAID_HIP3_TAIL);
    expect(window?.firstHour).toBe(latest - 19 * HOUR_MS);
    expect(window?.lastHour).toBe(latest - 12 * HOUR_MS);
    expect(((window?.lastHour ?? 0) - (window?.firstHour ?? 0)) / HOUR_MS + 1).toBe(FUNDING_PAID_HIP3_TAIL);
  });
});

describe('the tiers', () => {
  it('ranks the HIP-3 markets among themselves: the 40 largest are hot, the rest slow, every native market is native', async () => {
    const candidates = paidCandidates((await marketsSnapshot(3, 45)).perps);
    expect(candidates.filter((c) => c.tier === 'native').map((c) => c.id)).toEqual(['BTC', 'N1', 'N2']);
    const hip3 = candidates.filter((c) => c.tier !== 'native');
    expect(hip3).toHaveLength(45);
    expect(hip3.slice(0, FUNDING_PAID_HIP3_HOT_MARKETS).every((c) => c.tier === 'hip3-hot')).toBe(true);
    expect(hip3.slice(FUNDING_PAID_HIP3_HOT_MARKETS).every((c) => c.tier === 'hip3-slow')).toBe(true);
    expect(hip3.every((c) => c.dex === 'xyz')).toBe(true);
    expect(candidates.find((c) => c.id === 'BTC')?.dex).toBe('');
  });

  it('reads a native or hot market whenever it is behind, and never one that is up to date', () => {
    const latest = T - HOUR_MS;
    const native: PaidCandidate = { id: 'BTC', dex: '', tier: 'native' };
    const hot: PaidCandidate = { id: 'xyz:A', dex: 'xyz', tier: 'hip3-hot' };
    for (const c of [native, hot]) {
      expect(isDue(c, latest, latest)).toBe(false);
      expect(isDue(c, latest - HOUR_MS, latest)).toBe(true);
      expect(isDue(c, null, latest)).toBe(true);
    }
  });

  it('reads a slow market in its own slot, at once when it has nothing or is over a period behind, and never when up to date', () => {
    const slow: PaidCandidate = { id: 'xyz:SLOW', dex: 'xyz', tier: 'hip3-slow' };
    const slot = slotOf(slow.id);
    expect(slot).toBeGreaterThanOrEqual(0);
    expect(slot).toBeLessThan(FUNDING_PAID_SLOW_EVERY_HOURS);
    // The latest labels of a 6 hour cycle: exactly one of them is this market's slot.
    const cycle = Array.from({ length: FUNDING_PAID_SLOW_EVERY_HOURS }, (_, k) => T - HOUR_MS * (k + 1));
    const inSlot = cycle.filter((latest) => isDue(slow, latest - 3 * HOUR_MS, latest));
    expect(inSlot).toHaveLength(1);
    expect(Math.floor(inSlot[0] / HOUR_MS) % FUNDING_PAID_SLOW_EVERY_HOURS).toBe(slot);
    for (const latest of cycle) {
      expect(isDue(slow, null, latest)).toBe(true);
      expect(isDue(slow, latest - (FUNDING_PAID_SLOW_EVERY_HOURS + 1) * HOUR_MS, latest)).toBe(true);
      expect(isDue(slow, latest, latest)).toBe(false);
    }
  });

  it('spreads the slow markets over the six slots', () => {
    const slots = new Set(Array.from({ length: 145 }, (_, k) => slotOf(`xyz:S${k}`)));
    expect(slots.size).toBe(FUNDING_PAID_SLOW_EVERY_HOURS);
  });

  it('reads a native market 6 hours at most and a HIP-3 one 8', () => {
    expect(tailOf({ id: 'BTC', dex: '', tier: 'native' })).toBe(6);
    expect(tailOf({ id: 'xyz:A', dex: 'xyz', tier: 'hip3-hot' })).toBe(8);
    expect(tailOf({ id: 'xyz:B', dex: 'xyz', tier: 'hip3-slow' })).toBe(8);
  });
});

describe('payments into rows', () => {
  const candidate: PaidCandidate = { id: 'xyz:XYZ100', dex: 'xyz', tier: 'hip3-hot' };

  it('stores the recorded payments of a window under the rows they belong to, with the payment time and the source', () => {
    const payments = RECORDED['xyz:XYZ100'];
    const window = tailWindow(FIRST_ROW_HOUR - HOUR_MS, FIRST_ROW_HOUR + 3 * HOUR_MS, 8);
    const rows = paidRowsOf(candidate, payments, window!, 'hl_paid');
    expect(rows.map((row) => row.hourMs)).toEqual([0, 1, 2, 3].map((k) => FIRST_ROW_HOUR + k * HOUR_MS));
    expect(rows[0]).toEqual({ market: 'xyz:XYZ100', dex: 'xyz', hourMs: FIRST_ROW_HOUR, rate: 0.00000625, paidAtMs: payments[0].time, source: 'hl_paid' });
    expect(rows[1].rate).toBe(-0.0000028169);
  });

  it('drops a payment outside the hours asked for, and keeps the last of a row paid twice', () => {
    const window = tailWindow(FIRST_ROW_HOUR - HOUR_MS, FIRST_ROW_HOUR, 1);
    const rows = paidRowsOf(candidate, [
      { time: FIRST_PAYMENT_MS + HOUR_MS, fundingRate: '0.5' },
      { time: FIRST_PAYMENT_MS + 5, fundingRate: '0.1' },
      { time: FIRST_PAYMENT_MS + 9, fundingRate: '0.2' },
    ], window!, 'hl_paid');
    expect(rows).toHaveLength(1);
    expect(rows[0].rate).toBe(0.2);
  });

  it('reads a rate of 0 as a rate, and refuses rows that are not payments', () => {
    const { payments, invalid } = parsePayments([
      { time: FIRST_PAYMENT_MS, fundingRate: '0' },
      { time: FIRST_PAYMENT_MS + HOUR_MS, fundingRate: 0.000004 },
      { time: 'x', fundingRate: '1' },
      { time: FIRST_PAYMENT_MS, fundingRate: 'abc' },
      { time: FIRST_PAYMENT_MS, fundingRate: '' },
      { time: FIRST_PAYMENT_MS },
      null,
    ]);
    expect(payments).toHaveLength(2);
    expect(invalid).toBe(5);
    const window = tailWindow(FIRST_ROW_HOUR - HOUR_MS, FIRST_ROW_HOUR + HOUR_MS, 8);
    expect(paidRowsOf(candidate, payments, window!, 'hl_paid').map((row) => row.rate)).toEqual([0, 0.000004]);
  });

  it('throws on an answer that is not a list, so the table is left alone and the next pass retries', () => {
    expect(() => parsePayments({ error: 'nope' })).toThrow('Unexpected fundingHistory payload');
    expect(() => parsePayments(null)).toThrow();
    expect(parsePayments([]).payments).toEqual([]);
  });
});
