import type { RawAssetCtx } from '../../clients/hyperliquid/websocket/all-dexs-ctx.ws.client';

/**
 * The HIP-3 universe, without any I/O: which provider reads a tour makes, how
 * the provider's rows and Hyperliquid's contexts become one row per market,
 * and how far the two sources are from each other.
 */

/** `allPerpMetas`, the fields read here. Slot 0 is the native perps. */
export type PerpMetas = ReadonlyArray<{
  universe?: ReadonlyArray<{ name: string; isDelisted?: boolean; maxLeverage?: number }>;
} | null>;

export interface Hip3DexMeta {
  dex: string;
  /** Every market of the DEX, in universe order (the order of Hyperliquid's context frames). */
  markets: ReadonlyArray<{ coin: string; isDelisted: boolean; maxLeverage: number | null }>;
  live: number;
}

/** One provider read of a tour: a whole DEX, or one market of it. */
export type Hip3Read = { dex: string; by: 'dex' } | { dex: string; by: 'coin'; coin: string };

/** A row of the data API's `/hip3/snapshots`, the fields read here. */
export interface ProviderSnapshotRow {
  dex_id?: unknown;
  coin?: unknown;
  current_mark_price?: unknown;
  current_oracle_price?: unknown;
  current_funding_rate?: unknown;
  open_interest?: unknown;
  volume_24h?: unknown;
  fees_24h?: unknown;
  trades_24h?: unknown;
  total_volume_cumulative?: unknown;
  total_fees_cumulative?: unknown;
  is_halted?: unknown;
  last_update?: unknown;
}

/** What the data API said of a market, and when we read it. */
export interface Hip3Reference {
  markPx: number | null;
  oraclePx: number | null;
  /** Hourly rate, as a fraction. */
  fundingRate: number | null;
  /** In the market's own unit (not dollars). */
  openInterest: number | null;
  volume24hUsd: number | null;
  fees24hUsd: number | null;
  trades24h: number | null;
  totalVolumeUsd: number | null;
  totalFeesUsd: number | null;
  /** When the provider computed the row (its `last_update`), epoch ms. */
  updatedAt: number | null;
  /** When we read it, epoch ms. */
  readAt: number;
}

/** What Hyperliquid pushed last for a market. Its time is the snapshot's `liveAt`. */
export interface Hip3Live {
  markPx: number | null;
  oraclePx: number | null;
  midPx: number | null;
  fundingRate: number | null;
  openInterest: number | null;
  volume24hUsd: number | null;
  /** Yesterday's price: the 24 h change, which the data API does not have. */
  prevDayPx: number | null;
  /** (mark - oracle) premium as Hyperliquid computes it, a fraction (0.001 = 10 basis points). Null when it has none. */
  premium: number | null;
  /** Prices a market order of Hyperliquid's impact notional would reach: [bid side, ask side]. */
  impactPxs: [number, number] | null;
  /** 24 h volume in the market's own unit (not dollars). */
  dayBaseVlm: number | null;
}

export interface Hip3UniverseMarket {
  coin: string;
  dex: string;
  /** The data API's `is_halted` when it was read, Hyperliquid's `isDelisted` otherwise. */
  isHalted: boolean;
  maxLeverage: number | null;
  /** Null for a market no tour reads (every market of a DEX with nothing live) or read too long ago. */
  reference: Hip3Reference | null;
  /** Null until Hyperliquid's first frame, and for a market the frame does not carry. */
  live: Hip3Live | null;
}

export interface Hip3SourceGap {
  /** A DEX name, or `all` for the sum of the DEX read. */
  scope: string;
  field: 'openInterestUsd' | 'volume24hUsd';
  reference: number;
  live: number;
  gapPct: number;
}

export interface Hip3Comparison {
  at: number;
  /** Markets with both a reference and a live context. */
  markets: number;
  /** Sum over those markets, both sources. */
  openInterestUsd: { reference: number; live: number; gapPct: number | null };
  volume24hUsd: { reference: number; live: number; gapPct: number | null };
  /** The sums (all, then per DEX) further apart than the limit. */
  over: Hip3SourceGap[];
}

/** Provider billing, measured 2026-09 and again 2026-11-26: 2 credits a call plus 1 per 10 rows. */
export const PROVIDER_CALL_CREDITS = 2;
export const PROVIDER_ROWS_PER_CREDIT = 10;
/** The two sources further apart than this are logged. */
export const SOURCE_GAP_LIMIT_PCT = 1;
/** A DEX's sum under this many dollars is not compared: a few trades move it by more than the limit. */
export const SOURCE_GAP_MIN_USD = 100_000;

/** A number from a string or a number; null for anything absent or not finite (never 0 for a missing value). */
export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** The provider's times carry no zone and are UTC (`2026-11-30T14:43:54.779000`). */
export function providerTimeMs(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null;
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The DEX a slot of `allPerpMetas` holds: the prefix of its first market (`xyz` of `xyz:XYZ100`). Null for the
 * first slot (the main DEX), an empty slot, and a first market with no prefix. The slot's own markets name it, so
 * no other list has to be in the same order as `allPerpMetas`.
 */
export function slotDex(entry: { universe?: ReadonlyArray<{ name: string }> } | null, slot: number): string | null {
  if (slot === 0 || !entry?.universe?.length) return null;
  const first = entry.universe[0].name;
  const cut = first.indexOf(':');
  return cut > 0 ? first.slice(0, cut) : null;
}

/** The HIP-3 DEX of `allPerpMetas` (every slot but the first), named by the prefix of their markets. */
export function hip3Dexes(metas: PerpMetas): Hip3DexMeta[] {
  const dexes: Hip3DexMeta[] = [];
  metas.forEach((entry, slot) => {
    const dex = slotDex(entry, slot);
    if (dex === null || !entry?.universe) return;
    const markets = entry.universe.map((market) => ({
      coin: market.name,
      isDelisted: market.isDelisted === true,
      maxLeverage: typeof market.maxLeverage === 'number' ? market.maxLeverage : null,
    }));
    dexes.push({ dex, markets, live: markets.filter((market) => !market.isDelisted).length });
  });
  return dexes;
}

/** What one call returning `rows` rows costs, in credits. */
export function readCredits(rows: number): number {
  return PROVIDER_CALL_CREDITS + Math.ceil(rows / PROVIDER_ROWS_PER_CREDIT);
}

/**
 * The provider reads of one tour. A DEX with nothing live is not read: its
 * markets are halted and Hyperliquid says so for free. A DEX is read whole,
 * unless reading its live markets one by one costs less (one live market
 * among 24: 3 credits instead of 5). The provider has no filter on the state.
 */
export function planReads(dexes: readonly Hip3DexMeta[]): Hip3Read[] {
  const reads: Hip3Read[] = [];
  for (const dex of dexes) {
    if (dex.live === 0) continue;
    const whole = readCredits(dex.markets.length);
    const oneByOne = dex.live * readCredits(1);
    if (oneByOne < whole) {
      for (const market of dex.markets) {
        if (!market.isDelisted) reads.push({ dex: dex.dex, by: 'coin', coin: market.coin });
      }
    } else {
      reads.push({ dex: dex.dex, by: 'dex' });
    }
  }
  return reads;
}

/** What the planned reads cost, in credits (the plan's own estimate, not the bill). */
export function planCredits(dexes: readonly Hip3DexMeta[]): number {
  let credits = 0;
  for (const dex of dexes) {
    if (dex.live === 0) continue;
    credits += Math.min(readCredits(dex.markets.length), dex.live * readCredits(1));
  }
  return credits;
}

/** A provider answer as rows: it sends a bare array, sometimes wrapped in `data`. */
export function snapshotRows(payload: unknown): ProviderSnapshotRow[] {
  if (Array.isArray(payload)) return payload as ProviderSnapshotRow[];
  if (payload && typeof payload === 'object') {
    const data = (payload as { data?: unknown }).data;
    if (Array.isArray(data)) return data as ProviderSnapshotRow[];
  }
  return [];
}

export function toReference(row: ProviderSnapshotRow, readAt: number): Hip3Reference {
  return {
    markPx: num(row.current_mark_price),
    oraclePx: num(row.current_oracle_price),
    fundingRate: num(row.current_funding_rate),
    openInterest: num(row.open_interest),
    volume24hUsd: num(row.volume_24h),
    fees24hUsd: num(row.fees_24h),
    trades24h: num(row.trades_24h),
    totalVolumeUsd: num(row.total_volume_cumulative),
    totalFeesUsd: num(row.total_fees_cumulative),
    updatedAt: providerTimeMs(row.last_update),
    readAt,
  };
}

/** `impactPxs` of a context: two prices, or null when either is missing. */
export function impactPxsOf(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const bid = num(value[0]);
  const ask = num(value[1]);
  return bid === null || ask === null ? null : [bid, ask];
}

export function toLive(ctx: RawAssetCtx): Hip3Live {
  return {
    markPx: num(ctx.markPx),
    oraclePx: num(ctx.oraclePx),
    midPx: num(ctx.midPx),
    fundingRate: num(ctx.funding),
    openInterest: num(ctx.openInterest),
    volume24hUsd: num(ctx.dayNtlVlm),
    prevDayPx: num(ctx.prevDayPx),
    premium: num(ctx.premium),
    impactPxs: impactPxsOf(ctx.impactPxs),
    dayBaseVlm: num(ctx.dayBaseVlm),
  };
}

/** What a market's last provider row said, kept between tours. */
export interface KeptReference {
  reference: Hip3Reference;
  isHalted: boolean;
}

/**
 * One row per HIP-3 market of `allPerpMetas`, in its order. `kept` holds the
 * last provider row of each market; one read longer ago than `maxAgeMs` no
 * longer counts as a reference. A DEX whose context list is not as long as its
 * universe (a listing between the two reads) gets no live values: contexts
 * carry no name, so a list off by one would put every price on the wrong
 * market.
 */
export function assembleUniverse(
  dexes: readonly Hip3DexMeta[],
  kept: ReadonlyMap<string, KeptReference>,
  liveByDex: ReadonlyMap<string, readonly RawAssetCtx[]> | null,
  now: number,
  maxAgeMs: number
): Hip3UniverseMarket[] {
  const markets: Hip3UniverseMarket[] = [];
  for (const dex of dexes) {
    const ctxs = liveByDex?.get(dex.dex);
    const aligned = ctxs !== undefined && ctxs.length === dex.markets.length;
    dex.markets.forEach((market, index) => {
      const entry = kept.get(market.coin);
      const fresh = entry !== undefined && now - entry.reference.readAt <= maxAgeMs;
      const ctx = aligned ? ctxs[index] : undefined;
      markets.push({
        coin: market.coin,
        dex: dex.dex,
        isHalted: fresh ? entry.isHalted : market.isDelisted,
        maxLeverage: market.maxLeverage,
        reference: fresh ? entry.reference : null,
        live: ctx ? toLive(ctx) : null,
      });
    });
  }
  return markets;
}

function gapPct(reference: number, live: number): number | null {
  const base = Math.max(Math.abs(reference), Math.abs(live));
  if (base === 0) return null;
  return (Math.abs(reference - live) / base) * 100;
}

/**
 * The data API next to Hyperliquid, on the markets both describe and that are
 * not halted: open interest (in dollars, each at its own mark price) and 24 h
 * volume, summed over all of them and per DEX. Sums, because that is what was
 * measured (0.01 % and 0.03 % apart on 2026-11-25) and what a page shows; a
 * single thin market moves by more than 1 % between two reads taken a few
 * seconds apart.
 */
export function compareSources(markets: readonly Hip3UniverseMarket[], at: number): Hip3Comparison {
  const sums = new Map<string, { oiRef: number; oiLive: number; volRef: number; volLive: number }>();
  const bucket = (scope: string): { oiRef: number; oiLive: number; volRef: number; volLive: number } => {
    let entry = sums.get(scope);
    if (!entry) {
      entry = { oiRef: 0, oiLive: 0, volRef: 0, volLive: 0 };
      sums.set(scope, entry);
    }
    return entry;
  };

  let counted = 0;
  for (const market of markets) {
    const { reference, live } = market;
    if (market.isHalted || !reference || !live) continue;
    counted++;
    const oiRef = (reference.openInterest ?? 0) * (reference.markPx ?? 0);
    const oiLive = (live.openInterest ?? 0) * (live.markPx ?? 0);
    for (const scope of ['all', market.dex]) {
      const entry = bucket(scope);
      entry.oiRef += oiRef;
      entry.oiLive += oiLive;
      entry.volRef += reference.volume24hUsd ?? 0;
      entry.volLive += live.volume24hUsd ?? 0;
    }
  }

  const all = sums.get('all') ?? { oiRef: 0, oiLive: 0, volRef: 0, volLive: 0 };
  const over: Hip3SourceGap[] = [];
  for (const [scope, entry] of sums) {
    const pairs: Array<[Hip3SourceGap['field'], number, number]> = [
      ['openInterestUsd', entry.oiRef, entry.oiLive],
      ['volume24hUsd', entry.volRef, entry.volLive],
    ];
    for (const [field, reference, live] of pairs) {
      if (Math.max(reference, live) < SOURCE_GAP_MIN_USD) continue;
      const gap = gapPct(reference, live);
      if (gap !== null && gap > SOURCE_GAP_LIMIT_PCT) {
        over.push({ scope, field, reference, live, gapPct: Math.round(gap * 100) / 100 });
      }
    }
  }

  return {
    at,
    markets: counted,
    openInterestUsd: { reference: all.oiRef, live: all.oiLive, gapPct: gapPct(all.oiRef, all.oiLive) },
    volume24hUsd: { reference: all.volRef, live: all.volLive, gapPct: gapPct(all.volRef, all.volLive) },
    over,
  };
}
