import type { HistoryFill, HistoryFillKind } from '../../../src/contracts/perps/history-fill';

/** A status of a fill, running by default: 212 of 371 markets, the figure of the page's status line. */
export function fillStatus(kind: HistoryFillKind, over: Partial<HistoryFill> = {}): HistoryFill {
  return {
    kind,
    state: 'running',
    marketsDone: 212,
    marketsTotal: 371,
    marketsFailed: 0,
    depthDays: kind === 'funding' ? 14 : 8,
    startedAt: 1_796_713_000_000,
    updatedAt: 1_796_713_300_000,
    ...over,
  };
}

/** One row of the hourly table as the fake keeps it. */
export interface FillRow {
  dex: string;
  markPx: number | null;
  oiUnits: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  fundingSampled: number | null;
  fundingPaid: number | null;
  sampledAt: number;
  source: string;
}

const HOUR = 3_600_000;

/**
 * An in-memory stand-in for the statements the two fills use. It keeps the rules of the real ones (`fillPaidHours` only
 * fills a row with no paid rate and creates a missing row with the funding columns; `fillOiHours` only fills a row with no
 * open interest and creates a missing row; a row the sampler wrote keeps its other columns), which `tests/db` checks
 * against the SQL.
 */
export function fakeFillTable(initial: Record<string, FillRow> = {}) {
  const rows = new Map<string, FillRow>(Object.entries(initial));
  const key = (market: string, hourMs: number): string => `${market}|${hourMs}`;
  const split = (k: string): [string, number] => [k.slice(0, k.lastIndexOf('|')), Number(k.slice(k.lastIndexOf('|') + 1))];
  const writes = { paid: [] as Array<readonly unknown[]>, oi: [] as Array<readonly unknown[]> };
  return {
    rows,
    key,
    writes,
    repository: {
      readPresentHours: jest.fn(async (figure: 'funding_paid' | 'oi_usd', from: number, to: number) => {
        const present = new Map<string, number[]>();
        for (const [k, row] of rows) {
          const [market, hour] = split(k);
          const has = figure === 'funding_paid' ? row.fundingPaid !== null : row.oiUsd !== null;
          if (has && hour >= from && hour <= to) present.set(market, [...(present.get(market) ?? []), hour].sort((a, b) => a - b));
        }
        return present;
      }),
      fillPaidHours: jest.fn(async (batch: ReadonlyArray<{ market: string; dex: string; hourMs: number; rate: number; paidAtMs: number; source: string }>) => {
        writes.paid.push([...batch]);
        let changed = 0;
        for (const row of new Map(batch.map((r) => [key(r.market, r.hourMs), r]))) {
          const [k, value] = row;
          const own = rows.get(k);
          if (own) {
            if (own.fundingPaid === null) {
              own.fundingPaid = value.rate;
              changed++;
            }
          } else {
            rows.set(k, { dex: value.dex, markPx: null, oiUnits: null, oiUsd: null, volume24hUsd: null, fundingSampled: null, fundingPaid: value.rate, sampledAt: value.paidAtMs, source: value.source });
            changed++;
          }
        }
        return changed;
      }),
      fillOiHours: jest.fn(async (batch: ReadonlyArray<{ market: string; dex: string; hourMs: number; markPx: number | null; oiUnits: number; oiUsd: number; volume24hUsd: number | null; sampledAtMs: number; source: string }>) => {
        writes.oi.push([...batch]);
        let changed = 0;
        for (const value of new Map(batch.map((r) => [key(r.market, r.hourMs), r])).values()) {
          const k = key(value.market, value.hourMs);
          const own = rows.get(k);
          if (own) {
            if (own.oiUsd === null) {
              own.oiUsd = value.oiUsd;
              own.oiUnits = value.oiUnits;
              own.markPx ??= value.markPx;
              own.volume24hUsd ??= value.volume24hUsd;
              changed++;
            }
          } else {
            rows.set(k, { dex: value.dex, markPx: value.markPx, oiUnits: value.oiUnits, oiUsd: value.oiUsd, volume24hUsd: value.volume24hUsd, fundingSampled: null, fundingPaid: null, sampledAt: value.sampledAtMs, source: value.source });
            changed++;
          }
        }
        return changed;
      }),
    },
  };
}

/** A row the sampler wrote: a market's state at the end of an hour. */
export const samplerRow = (over: Partial<FillRow> = {}): FillRow => ({
  dex: '',
  markPx: 100,
  oiUnits: 1_000,
  oiUsd: 100_000,
  volume24hUsd: 5_000_000,
  fundingSampled: 0.00001,
  fundingPaid: null,
  sampledAt: 0,
  source: 'snapshot',
  ...over,
});

export { HOUR as FILL_HOUR };
