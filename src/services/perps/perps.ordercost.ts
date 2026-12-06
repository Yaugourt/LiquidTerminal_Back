import { z } from 'zod';
import {
  PERPS_ORDER_COST_KEEP_MS,
  PERPS_ORDER_COST_MARKETS,
  PERPS_ORDER_COST_MIN_MINUTES,
  PERPS_ORDER_COST_STALE_AFTER_MS,
} from '../../constants/perps.cache';
import { ORDER_COST_SIZES_USD, type OrderCostBlock, type OrderCostCopy, type OrderCostRow, type PerSize } from '../../contracts/perps/order-cost';
import { PERPS_REASON, type PerpsStatus } from '../../contracts/perps/status';
import type { MarketRow } from '../../types/perps.types';

/**
 * The cost of a market order, pure: which markets are priced, how the data
 * indexer's hourly buckets and Hyperliquid's book become a row, what a pass
 * keeps of the previous one, and what the Overview block is made of.
 */

const HOUR_MS = 3_600_000;
const nullableNumber = z.number().nullable().optional();

/** One hourly bucket of `/market/slippage/{coin}`, as measured 2026-12-06 (times are UTC without a zone suffix). */
const bucketSchema = z.object({
  time: z.string(),
  mid_px: nullableNumber,
  spread_bps: nullableNumber,
  minutes: z.number().nullable().optional(),
  slip_10k_bps: nullableNumber,
  slip_10k_measurable_pct: nullableNumber,
  slip_100k_bps: nullableNumber,
  slip_100k_measurable_pct: nullableNumber,
  slip_1m_bps: nullableNumber,
  slip_1m_measurable_pct: nullableNumber,
});
export type SlippageBucket = z.infer<typeof bucketSchema>;

/** The buckets of an answer, oldest first; a bucket that is not what the contract says is left out. Throws when the answer is not a list. */
export function parseSlippage(answer: unknown): SlippageBucket[] {
  if (!Array.isArray(answer)) throw new Error('Unexpected slippage payload');
  return answer
    .flatMap((raw) => {
      const parsed = bucketSchema.safeParse(raw);
      return parsed.success && utcMs(parsed.data.time) !== null ? [parsed.data] : [];
    })
    .sort((a, b) => (utcMs(a.time) as number) - (utcMs(b.time) as number));
}

/** Epoch ms of a UTC time with or without a zone suffix; null when unparseable. */
function utcMs(time: string): number | null {
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(time) ? time : `${time}Z`);
  return Number.isFinite(ms) ? ms : null;
}

const finite = (value: number | null | undefined): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * The bucket that stands for "now": the hour in progress once it holds
 * `PERPS_ORDER_COST_MIN_MINUTES` recorded minutes (a bucket of one minute is
 * noise), else the latest bucket that does, else the latest there is. Null for
 * an empty list.
 */
export function pickBucket(buckets: SlippageBucket[]): SlippageBucket | null {
  for (let i = buckets.length - 1; i >= 0; i--) {
    if ((buckets[i].minutes ?? 0) >= PERPS_ORDER_COST_MIN_MINUTES) return buckets[i];
  }
  return buckets.length > 0 ? buckets[buckets.length - 1] : null;
}

/** A row from the data indexer's bucket. */
export function rowFromBucket(id: string, dex: string | null, bucket: SlippageBucket, readAt: number): OrderCostRow {
  const hourStart = utcMs(bucket.time) as number;
  return {
    id,
    dex,
    source: 'hypedexer',
    hourStart,
    minutes: typeof bucket.minutes === 'number' ? Math.round(bucket.minutes) : null,
    midPx: finite(bucket.mid_px),
    spreadBps: finite(bucket.spread_bps),
    costBps: { usd10k: finite(bucket.slip_10k_bps), usd100k: finite(bucket.slip_100k_bps), usd1m: finite(bucket.slip_1m_bps) },
    measurablePct: {
      usd10k: finite(bucket.slip_10k_measurable_pct),
      usd100k: finite(bucket.slip_100k_measurable_pct),
      usd1m: finite(bucket.slip_1m_measurable_pct),
    },
    readAt,
  };
}

type Level = { px: number; sz: number };

const bookSideSchema = z.array(z.object({ px: z.coerce.number(), sz: z.coerce.number() }));
const bookSchema = z.object({ time: z.number().optional(), levels: z.tuple([bookSideSchema, bookSideSchema]) });

/**
 * The average price of a market order that spends `usd` dollars walking `levels` (best first), or null when the
 * levels hold less than `usd`: the order does not fit in the book read, which is not a cost of 0.
 */
function averagePrice(levels: Level[], usd: number): number | null {
  let left = usd;
  let base = 0;
  for (const level of levels) {
    if (!(level.px > 0) || !(level.sz > 0)) continue;
    const notional = level.px * level.sz;
    const take = Math.min(left, notional);
    base += take / level.px;
    left -= take;
    if (left <= 1e-9) return usd / base;
  }
  return null;
}

/**
 * A row from one `l2Book` read (20 levels a side): the cost of each size is the average of a buy walking the
 * asks and a sell walking the bids, in basis points against the mid. A size larger than either side holds
 * is null with `measurablePct` 0. Null when the book has no best bid and ask or is not what Hyperliquid answers.
 */
export function rowFromBook(id: string, dex: string | null, answer: unknown, readAt: number): OrderCostRow | null {
  const parsed = bookSchema.safeParse(answer);
  if (!parsed.success) return null;
  const [bids, asks] = parsed.data.levels;
  if (bids.length === 0 || asks.length === 0) return null;
  const bid = bids[0].px;
  const ask = asks[0].px;
  const mid = (bid + ask) / 2;
  if (!(mid > 0) || !(ask >= bid)) return null;
  const cost = ORDER_COST_SIZES_USD.map((usd) => {
    const buy = averagePrice(asks, usd);
    const sell = averagePrice(bids, usd);
    if (buy === null || sell === null) return null;
    return (((buy - mid) / mid + (mid - sell) / mid) / 2) * 10_000;
  });
  const measurable = cost.map((c) => (c === null ? 0 : 100));
  return {
    id,
    dex,
    source: 'hyperliquid',
    hourStart: null,
    minutes: null,
    midPx: mid,
    spreadBps: ((ask - bid) / mid) * 10_000,
    costBps: { usd10k: cost[0], usd100k: cost[1], usd1m: cost[2] },
    measurablePct: { usd10k: measurable[0], usd100k: measurable[1], usd1m: measurable[2] },
    readAt: finite(parsed.data.time) ?? readAt,
  };
}

/** The markets priced: the largest by 24 h volume among the rows, largest first, ties by id. */
export function selectMarkets(rows: MarketRow[], count: number = PERPS_ORDER_COST_MARKETS): Array<{ id: string; dex: string | null }> {
  return rows
    .filter((row) => typeof row.volume24hUsd === 'number' && row.volume24hUsd > 0)
    .sort((a, b) => (b.volume24hUsd as number) - (a.volume24hUsd as number) || a.id.localeCompare(b.id))
    .slice(0, count)
    .map((row) => ({ id: row.id, dex: row.dex }));
}

/**
 * What a pass keeps: for each wanted market its fresh row, else the previous row of that market while it is
 * younger than `PERPS_ORDER_COST_KEEP_MS`, in the order of `wanted`. A market that left the list takes its row
 * with it.
 */
export function mergeOrderCost(previous: OrderCostCopy | null, wanted: string[], fresh: Map<string, OrderCostRow>, now: number): OrderCostCopy {
  const before = new Map((previous?.rows ?? []).map((row) => [row.id, row]));
  const rows: OrderCostRow[] = [];
  for (const id of wanted) {
    const row = fresh.get(id) ?? before.get(id);
    if (row && now - row.readAt <= PERPS_ORDER_COST_KEEP_MS) rows.push(row);
  }
  return { wanted, rows };
}

/** What the overview block reads of a copy. */
export interface OrderCostView {
  block: OrderCostBlock;
  /** Oldest row's read time. */
  readAt: number;
  status: PerpsStatus;
  reasons: string[];
  /** The rows came from the data indexer, from Hyperliquid, or both. */
  sources: Array<'hypedexer' | 'hyperliquid'>;
}

/**
 * The block's content and standing from a copy at `now`, or null when no row is young enough to show.
 * `stale`: the oldest row was read more than three periods ago. `partial`: a wanted market has no row.
 */
export function orderCostView(copy: OrderCostCopy | null, now: number): OrderCostView | null {
  if (!copy) return null;
  const rows = copy.rows.filter((row) => now - row.readAt <= PERPS_ORDER_COST_KEEP_MS);
  if (rows.length === 0) return null;
  const missing = copy.wanted.filter((id) => !rows.some((row) => row.id === id));
  const readAt = Math.min(...rows.map((row) => row.readAt));
  const stale = now - readAt > PERPS_ORDER_COST_STALE_AFTER_MS;
  const withCost = rows.filter((row) => row.costBps.usd1m !== null);
  const byCost = [...withCost].sort((a, b) => (a.costBps.usd1m as number) - (b.costBps.usd1m as number));
  const ends = (row: OrderCostRow | undefined) => (row ? { id: row.id, costBps: row.costBps.usd1m as number } : null);
  const reasons: string[] = [];
  if (missing.length > 0) reasons.push(PERPS_REASON.ORDER_COST_MARKETS_MISSING);
  if (stale) reasons.push(PERPS_REASON.ORDER_COST_STALE);
  return {
    block: {
      sizesUsd: [10_000, 100_000, 1_000_000],
      rows,
      missing,
      mostExpensive: ends(byCost[byCost.length - 1]),
      cheapest: ends(byCost[0]),
    },
    readAt,
    status: missing.length > 0 ? 'partial' : stale ? 'stale' : 'ok',
    reasons,
    sources: [...new Set(rows.map((row) => row.source))],
  };
}

/** The start of the hour before `now`: where a slippage read starts, so it holds the last full hour and the one in progress. */
export function slippageStart(now: number): number {
  return Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;
}

export type { PerSize };
