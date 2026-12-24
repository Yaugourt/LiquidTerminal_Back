import type { PaidHourRow } from '../../../src/repositories/prisma/perp-market-hourly.repository';
import type { Payment } from '../../../src/services/perps/perps.funding-paid';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { handSnapshot, market } from './funding-inputs';
import payments from './funding-payments-2026-12-07.json';

/**
 * Inputs of the paid funding tail reads. The payments are a RECORDED Hyperliquid answer (`fundingHistory`
 * of BTC and of xyz:XYZ100, read 2026-12-07 01:36 UTC, the first 30 rows of each: payments stamped 39 ms,
 * 10 ms, 56 ms ... after each hour from 2026-11-07 02:00 UTC). HypeDexer's `/funding/fundingHistory`
 * documents the same four fields per row (coin, fundingRate, premium, time); no HypeDexer answer was recorded.
 */

export const HOUR_MS = 3_600_000;

/** The recorded payments of a market, oldest first. */
export const RECORDED: Readonly<Record<string, ReadonlyArray<Payment & { coin: string; premium: string }>>> = payments as unknown as Record<string, Array<Payment & { coin: string; premium: string }>>;

/** The stamp of the first recorded payment: 2026-11-07 02:00:00.039 UTC. */
export const FIRST_PAYMENT_MS = RECORDED.BTC[0].time;
/** The hour label of the row that payment belongs to: 01:00. */
export const FIRST_ROW_HOUR = Math.floor(FIRST_PAYMENT_MS / HOUR_MS) * HOUR_MS - HOUR_MS;

/**
 * What an upstream answers for `fundingHistory`: the payments of a market whose time is in
 * `[startTime, endTime]` (both inclusive), oldest first, as both Hyperliquid and HypeDexer take a window.
 * `synthetic` markets (any id without a recording) get one payment 20 ms after every hour of the span.
 */
export function paymentsBetween(id: string, startTime: number, endTime: number): Array<Payment & { coin: string; premium: string }> {
  const recorded = RECORDED[id];
  if (recorded) return recorded.filter((payment) => payment.time >= startTime && payment.time <= endTime).map((payment) => ({ ...payment }));
  const rows: Array<Payment & { coin: string; premium: string }> = [];
  for (let hour = Math.ceil(startTime / HOUR_MS) * HOUR_MS; hour + 20 <= endTime; hour += HOUR_MS) {
    rows.push({ coin: id, fundingRate: '0.0000125', premium: '0', time: hour + 20 });
  }
  return rows;
}

/** A snapshot of `native` native markets and `hip3` HIP-3 markets (xyz:M1, xyz:M2, ...), the first of each the largest. */
export async function marketsSnapshot(native: number, hip3: number): Promise<PerpsSnapshot> {
  const markets = [
    ...Array.from({ length: native }, (_, index) => market(index === 0 ? 'BTC' : `N${index}`, { oi: 10_000_000 - index * 1_000 })),
    ...Array.from({ length: hip3 }, (_, index) => market(`xyz:M${index + 1}`, { oi: 9_000_000 - index * 1_000 })),
  ];
  return handSnapshot(markets);
}

/** One row of the table as the fake stores it. */
export interface FakeRow {
  dex: string;
  oiUsd: number | null;
  fundingSampled: number | null;
  fundingPaid: number | null;
  sampledAt: number;
  source: string;
}

/**
 * An in-memory stand-in for the two statements the loops use. It keeps the rules of the real ones (a row that
 * exists keeps every column but `funding_paid`, a missing row is created with the funding columns only, the last
 * entry of a batch wins), which the real-Postgres test checks against the SQL.
 */
export function fakeTable(initial: Record<string, FakeRow> = {}) {
  const rows = new Map<string, FakeRow>(Object.entries(initial));
  const key = (market: string, hourMs: number): string => `${market}|${hourMs}`;
  const calls = { reads: 0, writes: [] as PaidHourRow[][] };
  return {
    rows,
    calls,
    key,
    repository: {
      readLastPaidHours: jest.fn(async (fromHour: number) => {
        calls.reads++;
        const last = new Map<string, number>();
        for (const [k, row] of rows) {
          const [market, hour] = [k.slice(0, k.lastIndexOf('|')), Number(k.slice(k.lastIndexOf('|') + 1))];
          if (row.fundingPaid !== null && hour >= fromHour && hour > (last.get(market) ?? -Infinity)) last.set(market, hour);
        }
        return last;
      }),
      upsertPaidHours: jest.fn(async (batch: readonly PaidHourRow[]) => {
        calls.writes.push([...batch]);
        const last = new Map<string, PaidHourRow>(batch.map((row) => [key(row.market, row.hourMs), row]));
        for (const [k, row] of last) {
          const own = rows.get(k);
          if (own) own.fundingPaid = row.rate;
          else rows.set(k, { dex: row.dex, oiUsd: null, fundingSampled: null, fundingPaid: row.rate, sampledAt: row.paidAtMs, source: row.source });
        }
        return last.size;
      }),
    },
  };
}
