import {
  LIQUIDITY_BANDS_BP,
  LIQUIDITY_CLOSE_SAMPLE_AFTER_MS,
  LIQUIDITY_HISTORY_STALE_AFTER_TTLS,
  LIQUIDITY_HISTORY_STEP_MS,
  LIQUIDITY_HISTORY_TTL_S,
  LIQUIDITY_REST_PERIOD_MS,
  LIQUIDITY_STALE_AFTER_PERIODS,
  LIQUIDITY_TIER_A_PERIOD_MS,
  LIQUIDITY_TIER_A_SIZE,
} from '../../constants/perps.liquidity';
import { PERPS_ORDER_COST_KEEP_MS, PERPS_ORDER_COST_STALE_AFTER_MS } from '../../constants/perps.cache';
import type { MarketRow } from '../../contracts/perps/market-rows';
import type { Block } from '../../contracts/perps/overview';
import { ORDER_COST_SIZES_USD, type OrderCostCopy, type OrderCostRow } from '../../contracts/perps/order-cost';
import {
  type LiquidityBookRow,
  type LiquidityCost,
  type LiquidityCostRow,
  type LiquidityGroup,
  type LiquidityGroups,
  type LiquidityHistoryHours,
  type LiquidityMarketCost,
  type LiquidityMarketRow,
  type LiquidityRow,
  type LiquidityRows,
  type LiquidityScope,
  type LiquiditySeries,
  type LiquiditySeriesCopy,
  type LiquiditySort,
  type LiquidityTier,
  type LiquidityTierList,
  type PerpsLiquidity,
  type PerpsLiquidityHistory,
  type PerpsLiquidityMarket,
} from '../../contracts/perps/liquidity';
import { PERPS_REASON, type PerpsStatus } from '../../contracts/perps/status';
import type { LiquidityHourRead } from '../../repositories/prisma/perp-liquidity-hourly.repository';
import { utcDay } from './perps.history';
import { hourStartOf, hourlyGaps, windowStart } from './perps.market-hourly';
import { block, blockNeedingAll, missingPart, required, type Part } from './perps.overview';
import { selectMarkets } from './perps.ordercost';
import type { PerpsSnapshot } from './perps.snapshot.service';

/*
 * The Liquidity tab, without any I/O: which markets are read how often, what is due next, how a page's rows are
 * ranked, grouped and given their standing, how a read becomes a row of the hourly table, and how that table's
 * rows become a history. The reading of a book is in `perps.liquidity-books.ts`.
 */

/* ---- Which markets, how often ---- */

/**
 * Tier A: the markets whose order cost the Overview reads (the eight largest by 24 h volume), then the largest by
 * open interest, up to `size`. A pure function of the rows (ties by id), so the same market list always gives the same
 * tier. The eight are always in.
 */
export function tierAIds(rows: readonly MarketRow[], size: number = LIQUIDITY_TIER_A_SIZE): string[] {
  const eight = selectMarkets([...rows]).map((market) => market.id);
  const chosen = new Set(eight);
  const byOpenInterest = rows
    .filter((row) => typeof row.oiUsd === 'number' && row.oiUsd > 0 && !chosen.has(row.id))
    .sort((a, b) => (b.oiUsd as number) - (a.oiUsd as number) || a.id.localeCompare(b.id));
  return [...eight, ...byOpenInterest.map((row) => row.id)].slice(0, Math.max(size, eight.length));
}

/**
 * The tier A list for the UTC day of `now`. The list kept for the day stays as long as it still holds the eight
 * order-cost markets (their volume can reorder within the day) and is made again otherwise, and at midnight UTC:
 * a market does not hop in and out of the 5-minute tier as open interest shuffles. `changed` tells the caller to keep it.
 */
export function resolveTierList(rows: readonly MarketRow[], held: LiquidityTierList | null, now: number): { list: LiquidityTierList; changed: boolean } {
  const day = utcDay(now);
  const eight = selectMarkets([...rows]).map((market) => market.id);
  if (held && held.day === day && eight.every((id) => held.ids.includes(id))) return { list: held, changed: false };
  return { list: { day, ids: tierAIds(rows) }, changed: true };
}

/** The tier A markets that are still in the market list, in the list's order. */
export function effectiveTier(list: LiquidityTierList | null, rows: readonly MarketRow[]): string[] {
  if (!list) return [];
  const known = new Set(rows.map((row) => row.id));
  return list.ids.filter((id) => known.has(id));
}

/** How often a tier's markets are read. */
export const periodOf = (tier: LiquidityTier): number => (tier === 'A' ? LIQUIDITY_TIER_A_PERIOD_MS : LIQUIDITY_REST_PERIOD_MS);

/** What decides which market is read next. */
export interface DueInput {
  /** Every market of the list, in any order. */
  markets: readonly string[];
  /** Tier A's markets. */
  tierA: ReadonlySet<string>;
  /** When each market was last read (a market that was never read is absent). */
  readAt: ReadonlyMap<string, number>;
  /** Markets left alone until the time (a read of theirs failed). */
  failedUntil: ReadonlyMap<string, number>;
  /** False: the hourly read of the other markets is switched off, only tier A is read. */
  includeRest: boolean;
  now: number;
}

/**
 * The market to read now, or null when none is due. Tier A first, then the others; within a tier, the longest
 * unread first (a market never read comes before any), ties by id. A market is due once its tier's period has
 * passed since its last read, so reads spread themselves along the period instead of coming in a burst.
 */
export function nextDue(input: DueInput): { id: string; tier: LiquidityTier } | null {
  let best: { id: string; tier: LiquidityTier; at: number } | null = null;
  for (const id of input.markets) {
    const tier: LiquidityTier = input.tierA.has(id) ? 'A' : 'rest';
    if (tier === 'rest' && !input.includeRest) continue;
    if ((input.failedUntil.get(id) ?? 0) > input.now) continue;
    const at = input.readAt.get(id) ?? Number.NEGATIVE_INFINITY;
    if (input.now - at < periodOf(tier)) continue;
    const better =
      best === null ||
      (tier === 'A' && best.tier === 'rest') ||
      (tier === best.tier && (at < best.at || (at === best.at && id < best.id)));
    if (better) best = { id, tier, at };
  }
  return best ? { id: best.id, tier: best.tier } : null;
}

/* ---- The hourly table ---- */

/**
 * Whether a read is written to the hour's row: when the market has no row for that hour yet, and once more by the
 * first read at or after the close-sample minute, so the stored row is the later of the hour's two samples.
 * `lastWrittenAt` is the read time of this market's last write (undefined: none in this process).
 */
export function shouldWrite(lastWrittenAt: number | undefined, readAt: number): boolean {
  const hour = hourStartOf(readAt);
  if (lastWrittenAt === undefined || lastWrittenAt < hour) return true;
  const closeAt = hour + LIQUIDITY_CLOSE_SAMPLE_AFTER_MS;
  return readAt >= closeAt && lastWrittenAt < closeAt;
}

/** What the hourly table stores of a read: the mid, the spread and the six depths. Null when the book had no mid (nothing to keep). */
export interface HourSample {
  market: string;
  hourMs: number;
  sampledAt: number;
  midPx: number;
  spreadBp: number;
  bid10Usd: number | null;
  ask10Usd: number | null;
  bid50Usd: number | null;
  ask50Usd: number | null;
  bid100Usd: number | null;
  ask100Usd: number | null;
}

/** The sample a read gives the hourly table; null for a book with no mid, which says nothing about liquidity. */
export function hourSampleOf(row: LiquidityBookRow): HourSample | null {
  if (row.midPx === null || row.spreadBp === null) return null;
  return {
    market: row.id,
    hourMs: hourStartOf(row.readAt),
    sampledAt: row.readAt,
    midPx: row.midPx,
    spreadBp: row.spreadBp,
    bid10Usd: row.bands['10'].bid.usd,
    ask10Usd: row.bands['10'].ask.usd,
    bid50Usd: row.bands['50'].bid.usd,
    ask50Usd: row.bands['50'].ask.usd,
    bid100Usd: row.bands['100'].bid.usd,
    ask100Usd: row.bands['100'].ask.usd,
  };
}

/** What the hourly table stores of an order-cost row. */
export interface SlipSample {
  market: string;
  hourMs: number;
  slip10kBp: number | null;
  slip100kBp: number | null;
  slip1mBp: number | null;
}

/** The slip figures of the order-cost rows of a copy, for the hour `now` falls in; a row with no figure is left out. */
export function slipSamplesOf(rows: readonly OrderCostRow[], now: number): SlipSample[] {
  return rows
    .filter((row) => row.costBps.usd10k !== null || row.costBps.usd100k !== null || row.costBps.usd1m !== null)
    .map((row) => ({ market: row.id, hourMs: hourStartOf(now), slip10kBp: row.costBps.usd10k, slip100kBp: row.costBps.usd100k, slip1mBp: row.costBps.usd1m }));
}

/* ---- The page ---- */

const nullableMedian = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** A row is `stale` once its last read is older than two periods of its tier. */
function isStale(row: LiquidityBookRow, tier: LiquidityTier, now: number): boolean {
  return now - row.readAt > LIQUIDITY_STALE_AFTER_PERIODS * periodOf(tier);
}

/** The figure a sort ranks by; null when the row has none. Depth: the larger the better; spread and cost: the smaller. */
function sortKey(sort: LiquiditySort, row: LiquidityBookRow, cost: LiquidityCostRow | undefined): number | null {
  if (sort === 'depth50') return row.bands['50'].totalUsd;
  if (sort === 'spread') return row.spreadBp;
  return cost?.costBps?.usd100k ?? null;
}

/** The rows in the order of `sort`, rows without the figure last, ties by id, each with its rank (null without the figure). */
export function rankRows(rows: readonly LiquidityBookRow[], sort: LiquiditySort, costs: ReadonlyMap<string, LiquidityCostRow>): Array<{ row: LiquidityBookRow; rank: number | null }> {
  const keyed = rows.map((row) => ({ row, key: sortKey(sort, row, costs.get(row.id)) }));
  const direction = sort === 'depth50' ? -1 : 1;
  keyed.sort((a, b) => {
    if (a.key === null || b.key === null) return a.key === b.key ? a.row.id.localeCompare(b.row.id) : a.key === null ? 1 : -1;
    return direction * (a.key - b.key) || a.row.id.localeCompare(b.row.id);
  });
  let rank = 0;
  return keyed.map(({ row, key }) => ({ row, rank: key === null ? null : ++rank }));
}

function groupOf(key: string, rows: readonly LiquidityBookRow[]): LiquidityGroup {
  const depthUsd = { '10': null as number | null, '50': null as number | null, '100': null as number | null };
  const depthMarkets = { '10': 0, '50': 0, '100': 0 };
  for (const band of LIQUIDITY_BANDS_BP) {
    const totals = rows.map((row) => row.bands[String(band) as '10' | '50' | '100'].totalUsd).filter((total): total is number => total !== null);
    depthMarkets[String(band) as '10' | '50' | '100'] = totals.length;
    depthUsd[String(band) as '10' | '50' | '100'] = totals.length === 0 ? null : Math.round(totals.reduce((sum, total) => sum + total, 0) * 100) / 100;
  }
  return { key, markets: rows.length, medianSpreadBp: nullableMedian(rows.map((row) => row.spreadBp).filter((spread): spread is number => spread !== null)), depthUsd, depthMarkets };
}

/** The aggregates of the rows of a scope: the whole scope, and each DEX (`native` first, then the most markets, then the name). */
export function groupRows(scope: LiquidityScope, rows: ReadonlyArray<{ row: LiquidityBookRow; dex: string | null }>): LiquidityGroups {
  const byDex = new Map<string, LiquidityBookRow[]>();
  for (const { row, dex } of rows) byDex.set(dex ?? 'native', [...(byDex.get(dex ?? 'native') ?? []), row]);
  const groups = [...byDex.entries()].map(([key, members]) => groupOf(key, members));
  groups.sort((a, b) => (a.key === 'native' ? -1 : b.key === 'native' ? 1 : b.markets - a.markets || a.key.localeCompare(b.key)));
  return { scope, total: groupOf('all', rows.map(({ row }) => row)), byDex: groups };
}

/** What the order-cost views hold: the Overview's eight markets and, when its switch is on, the others of tier A. */
export interface CostInputs {
  base: OrderCostCopy | null;
  extended: OrderCostCopy | null;
  /** Whether the paid read of the other tier A markets is on. */
  extendedOn: boolean;
}

/** One cost row per market of the page: its figures, or `null` and the reason why there are none (never 0). */
export function costRowsFor(ids: readonly string[], inputs: CostInputs, tierA: ReadonlySet<string>, now: number): LiquidityCostRow[] {
  const held = new Map<string, OrderCostRow>();
  for (const copy of [inputs.extended, inputs.base]) for (const row of copy?.rows ?? []) held.set(row.id, row);
  const wanted = new Set([...(inputs.base?.wanted ?? []), ...(inputs.extended?.wanted ?? [])]);
  return ids.map((id): LiquidityCostRow => {
    const row = held.get(id);
    if (row && now - row.readAt <= PERPS_ORDER_COST_KEEP_MS) {
      return { id, costBps: row.costBps, measurablePct: row.measurablePct, source: row.source, readAt: row.readAt, stale: now - row.readAt > PERPS_ORDER_COST_STALE_AFTER_MS, reason: null };
    }
    const reason = wanted.has(id)
      ? PERPS_REASON.LIQUIDITY_COST_NOT_READ
      : !tierA.has(id)
        ? PERPS_REASON.LIQUIDITY_COST_NOT_TIER_A
        : inputs.extendedOn
          ? PERPS_REASON.LIQUIDITY_COST_NOT_READ
          : PERPS_REASON.LIQUIDITY_COST_EXTENDED_OFF;
    return { id, costBps: null, measurablePct: null, source: null, readAt: null, stale: false, reason };
  });
}

interface Standing {
  status: PerpsStatus;
  readAt: number | null;
  reasons: string[];
}

/**
 * How far the rows can be trusted. No row: `unavailable`. Every row older than two periods of its tier: `stale`,
 * at the time of the newest read (Hyperliquid or the loop is down: the last pass with its time). Some rows old or
 * some markets without a read: `partial`. Else `ok`. `readAt` is the oldest read among the rows that are not old.
 */
function rowsStanding(rows: ReadonlyArray<{ readAt: number; stale: boolean }>, missing: number, restOff: number): Standing {
  if (rows.length === 0) return { status: 'unavailable', readAt: null, reasons: [PERPS_REASON.LIQUIDITY_NO_COPY] };
  const fresh = rows.filter((row) => !row.stale);
  if (fresh.length === 0) return { status: 'stale', readAt: Math.max(...rows.map((row) => row.readAt)), reasons: [PERPS_REASON.LIQUIDITY_STALE] };
  const reasons: string[] = [];
  if (fresh.length < rows.length) reasons.push(PERPS_REASON.LIQUIDITY_ROWS_STALE);
  if (missing > 0) reasons.push(PERPS_REASON.LIQUIDITY_MARKETS_MISSING);
  if (restOff > 0) reasons.push(PERPS_REASON.LIQUIDITY_REST_OFF);
  return { status: reasons.length > 0 ? 'partial' : 'ok', readAt: Math.min(...fresh.map((row) => row.readAt)), reasons };
}

/** Who answered the rows' books, in a fixed order: a row with no `source` is Hyperliquid's own answer (a fallback read, or a row kept before the relay). */
function booksSource(rows: readonly Pick<LiquidityBookRow, 'source'>[]): Array<'hypedexer' | 'hyperliquid'> {
  const seen = new Set(rows.map((row) => row.source ?? 'hyperliquid'));
  const sources = (['hypedexer', 'hyperliquid'] as const).filter((name) => seen.has(name));
  return sources.length > 0 ? sources : ['hyperliquid'];
}

function blockOf<T>(standing: Standing, source: Block<T>['source'], data: () => T): Block<T> {
  if (standing.status === 'unavailable') return { status: 'unavailable', readAt: null, source: [], reasons: standing.reasons, data: null };
  return { status: standing.status, readAt: standing.readAt, source, reasons: standing.reasons, data: data() };
}

/** The standing of the cost rows: no figure at all is `unavailable`; all figures old is `stale`; a market without one, or a figure old, is `partial`. */
function costStanding(rows: readonly LiquidityCostRow[]): Standing {
  const valued = rows.filter((row) => row.costBps !== null);
  if (valued.length === 0) return { status: 'unavailable', readAt: null, reasons: [PERPS_REASON.LIQUIDITY_COST_NO_COPY, ...new Set(rows.flatMap((row) => (row.reason ? [row.reason] : [])))] };
  const fresh = valued.filter((row) => !row.stale);
  if (fresh.length === 0) return { status: 'stale', readAt: Math.max(...valued.map((row) => row.readAt as number)), reasons: [PERPS_REASON.LIQUIDITY_COST_STALE] };
  const reasons = new Set(rows.flatMap((row) => (row.reason ? [row.reason] : [])));
  if (fresh.length < valued.length) reasons.add(PERPS_REASON.LIQUIDITY_COST_STALE);
  return { status: reasons.size > 0 ? 'partial' : 'ok', readAt: Math.min(...fresh.map((row) => row.readAt as number)), reasons: [...reasons] };
}

/** What `buildLiquidity` is made from. */
export interface LiquidityInputs {
  snapshot: PerpsSnapshot;
  scope: LiquidityScope;
  sort: LiquiditySort;
  /** The last read of each market, by id. */
  stored: ReadonlyMap<string, LiquidityBookRow>;
  /** The tier A markets of the day (already limited to the market list). */
  tier: readonly string[];
  cost: CostInputs;
  /** Whether the hourly read of the markets outside tier A is on: off, those markets have no row and say so, instead of looking late. */
  restOn: boolean;
  now: number;
}

/** The answer of `GET /perps/liquidity`: three blocks that each say how far they can be trusted. */
export function buildLiquidity(inputs: LiquidityInputs): PerpsLiquidity {
  const { snapshot, scope, sort, stored, now } = inputs;
  const tierA = new Set(inputs.tier);
  const marketRows = new Map(snapshot.perps.rows.map((row) => [row.id, row]));
  const ids = scope === 'top' ? [...inputs.tier] : snapshot.perps.rows.map((row) => row.id);
  const read = ids.flatMap((id) => (stored.has(id) ? [stored.get(id) as LiquidityBookRow] : []));
  const costRows = costRowsFor(ids, inputs.cost, tierA, now);
  const costById = new Map(costRows.map((row) => [row.id, row]));

  const ranked = rankRows(read, sort, costById).map(({ row, rank }): LiquidityRow => {
    const market = marketRows.get(row.id);
    const tier: LiquidityTier = tierA.has(row.id) ? 'A' : 'rest';
    // The row's `source` is told by the block, not repeated on each of the 364 rows.
    const book = { ...row };
    delete book.source;
    return { ...book, tier, name: market?.name ?? row.id, dex: market?.dex ?? null, stale: isStale(row, tier, now), rank };
  });
  const unread = ids.filter((id) => !stored.has(id));
  const restOff = inputs.restOn ? 0 : unread.filter((id) => !tierA.has(id)).length;
  const standing = rowsStanding(ranked, unread.length - restOff, restOff);

  const sources = booksSource(read);
  const rows = blockOf(standing, sources, (): LiquidityRows => ({ scope, sort, bandsBp: [10, 50, 100], markets: ids.length, withRead: read.length, rows: ranked }));
  const groups = blockOf(standing, sources, () => groupRows(scope, ranked.map((row) => ({ row, dex: row.dex }))));

  // The cost rows follow the order of the rows of the block, then the markets that have no read yet.
  const order = [...ranked.map((row) => row.id), ...unread];
  const orderedCosts = order.flatMap((id) => (costById.has(id) ? [costById.get(id) as LiquidityCostRow] : []));
  const costStandingOf = costStanding(orderedCosts);
  const cost = blockOf(
    costStandingOf,
    [...new Set(orderedCosts.flatMap((row) => (row.source ? [row.source] : [])))],
    (): LiquidityCost => ({ sizesUsd: [...ORDER_COST_SIZES_USD] as LiquidityCost['sizesUsd'], extended: inputs.cost.extendedOn, rows: orderedCosts })
  );

  return { updatedAt: now, seq: snapshot.seq, scope, sort, rows, groups, cost };
}

/**
 * The answer of `GET /perps/liquidity/market`: one market's row and cost row, taken from the answer of the list over every
 * market (`scope=all`) so that its figures and its rank are the list's own, to the digit. `market` is the id as the market
 * list names it. A market the books loop has not read yet is `unavailable` and says why (the hourly read of the markets
 * outside tier A is off, or the loop has not reached it); a read older than two periods of its tier is `stale`.
 */
export function buildLiquidityMarket(inputs: Omit<LiquidityInputs, 'scope'>, market: string): PerpsLiquidityMarket {
  const { snapshot, sort, now } = inputs;
  const tierA = new Set(inputs.tier);
  const list = buildLiquidity({ ...inputs, scope: 'all' });
  const listed = list.rows.data;
  const row = listed?.rows.find((candidate) => candidate.id === market) ?? null;
  const storedRow = inputs.stored.get(market);

  let rowStanding: Standing;
  if (row) rowStanding = rowsStanding([row], 0, 0);
  else if (!listed) rowStanding = { status: 'unavailable', readAt: null, reasons: list.rows.reasons };
  else rowStanding = { status: 'unavailable', readAt: null, reasons: [!inputs.restOn && !tierA.has(market) ? PERPS_REASON.LIQUIDITY_REST_OFF : PERPS_REASON.LIQUIDITY_MARKETS_MISSING] };

  const [costRow] = costRowsFor([market], inputs.cost, tierA, now);
  const costStandingOf = costStanding([costRow]);
  return {
    updatedAt: now,
    seq: snapshot.seq,
    market,
    sort,
    row: blockOf(
      rowStanding,
      booksSource(storedRow ? [storedRow] : []),
      (): LiquidityMarketRow => ({
        sort,
        bandsBp: [10, 50, 100],
        markets: listed?.markets ?? 0,
        withRead: listed?.withRead ?? 0,
        ranked: listed?.rows.filter((candidate) => candidate.rank !== null).length ?? 0,
        row: required(row),
      })
    ),
    cost: blockOf(
      costStandingOf,
      costRow.source ? [costRow.source] : [],
      (): LiquidityMarketCost => ({ sizesUsd: [...ORDER_COST_SIZES_USD] as LiquidityMarketCost['sizesUsd'], extended: inputs.cost.extendedOn, row: costRow })
    ),
  };
}

/* ---- History ---- */

/** The series of the `hours` hours ending with `lastHour`, from the rows the table gave (any order, hours outside the window ignored). An hour with no sample is null, never filled. */
export function buildSeries(rows: readonly LiquidityHourRead[], lastHour: number, hours: number): LiquiditySeries {
  const first = windowStart(lastHour, hours);
  const byHour = new Map<number, LiquidityHourRead>();
  for (const row of rows) if (row.hourMs >= first && row.hourMs <= lastHour) byHour.set(row.hourMs, row);
  const series: LiquiditySeries = {
    times: [],
    midPx: [],
    spreadBp: [],
    bid10Usd: [],
    ask10Usd: [],
    bid50Usd: [],
    ask50Usd: [],
    bid100Usd: [],
    ask100Usd: [],
    slip10kBp: [],
    slip100kBp: [],
    slip1mBp: [],
    gaps: [],
    coverage: { firstHourMs: null, lastHourMs: null, hours, present: 0, missingHours: 0 },
  };
  for (let hour = first; hour <= lastHour; hour += LIQUIDITY_HISTORY_STEP_MS) {
    const row = byHour.get(hour);
    series.times.push(hour);
    series.midPx.push(row?.midPx ?? null);
    series.spreadBp.push(row?.spreadBp ?? null);
    series.bid10Usd.push(row?.bid10Usd ?? null);
    series.ask10Usd.push(row?.ask10Usd ?? null);
    series.bid50Usd.push(row?.bid50Usd ?? null);
    series.ask50Usd.push(row?.ask50Usd ?? null);
    series.bid100Usd.push(row?.bid100Usd ?? null);
    series.ask100Usd.push(row?.ask100Usd ?? null);
    series.slip10kBp.push(row?.slip10kBp ?? null);
    series.slip100kBp.push(row?.slip100kBp ?? null);
    series.slip1mBp.push(row?.slip1mBp ?? null);
  }
  // An hour counts as present when a book was sampled in it: an hour that holds only an order-cost figure is a hole in the books.
  const { gaps, coverage } = hourlyGaps(
    [...byHour.values()].filter((row) => row.midPx !== null).map((row) => row.hourMs),
    lastHour,
    hours
  );
  return { ...series, gaps, coverage };
}

/**
 * The answer for a copy of a series. `unavailable` when no hour of the window has a book sample (the table is empty
 * or younger than the window's end: `LIQUIDITY_HISTORY_WARMING`); `partial` when the window starts before the table does
 * (`LIQUIDITY_HISTORY_WARMING`) or has hours missing after it (`LIQUIDITY_HISTORY_GAPS`); `stale` when the copy is older
 * than two of its periods and could not be read again; otherwise `ok`.
 */
export function buildLiquidityHistory(copy: LiquiditySeriesCopy, market: string, hours: LiquidityHistoryHours, now: number): PerpsLiquidityHistory {
  const { series } = copy;
  const stale = now - copy.computedAt > LIQUIDITY_HISTORY_STALE_AFTER_TTLS * LIQUIDITY_HISTORY_TTL_S[hours] * 1000;
  const copyPart: Part = { status: stale ? 'stale' : 'ok', readAt: copy.computedAt, source: ['liquidterminal'], reasons: stale ? [PERPS_REASON.LIQUIDITY_HISTORY_STALE] : [] };
  const gaps: Part[] = [];
  if (series.coverage.firstHourMs !== null && series.coverage.firstHourMs > series.times[0]) gaps.push(missingPart(PERPS_REASON.LIQUIDITY_HISTORY_WARMING));
  if (series.coverage.missingHours > 0) gaps.push(missingPart(PERPS_REASON.LIQUIDITY_HISTORY_GAPS));
  return {
    updatedAt: copy.computedAt,
    market,
    hours,
    series:
      series.coverage.present === 0
        ? blockNeedingAll([copyPart, missingPart(PERPS_REASON.LIQUIDITY_HISTORY_WARMING)], () => required(null))
        : block([copyPart], () => series, gaps),
  };
}
