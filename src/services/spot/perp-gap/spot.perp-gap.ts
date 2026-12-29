import { PERP_GAP_HOURS, PERP_GAP_PAIRS, PERP_GAP_RETRY_MS, PERP_GAP_SETTLE_MS, PERP_GAP_STALE_MS, type PerpGapId } from '../../../constants/spot.perp-gap';
import { SPOT_USDC_TOKEN_INDEX } from '../../../constants/spot';
import type { PriceSeries } from '../../../contracts/perps/series';
import { PERP_GAP_REASON, type PerpGapPair, type SpotPerpGap } from '../../../contracts/spot/perp-gap';
import { blockNeedingAll, missingPart, required, type Part } from '../../perps/perps.overview';
import { ageStatus } from '../../perps/perps.reference';
import { HOUR_MS } from '../../perps/perps.history';

/* The record of the spot and perp closes, pure: what to read next, what a reading adds, and the answer. Hours are by their start. */

/** Closing price by the start of the hour (epoch ms). */
type Closes = Record<string, number>;

export interface PerpGapRecord {
  spot: Closes;
  perp: Closes;
  /** Start of the first hour not asked yet on the spot side; null before the first read. */
  readUntil: number | null;
  /** When the last read of the spot side failed, until one succeeds. */
  failedAt: number | null;
}

export interface PerpGapStore {
  pairs: Partial<Record<PerpGapId, PerpGapRecord>>;
}

export const emptyPerpGapStore = (): PerpGapStore => ({ pairs: {} });
export const recordOf = (store: PerpGapStore, id: PerpGapId): PerpGapRecord => store.pairs[id] ?? { spot: {}, perp: {}, readUntil: null, failedAt: null };
/** Whether the spot side of a pair may be read: not while the wait after a failure lasts. */
export const mayRead = ({ failedAt }: PerpGapRecord, now: number): boolean => failedAt === null || now - failedAt >= PERP_GAP_RETRY_MS;

/** Start of the hour in progress, an hour being over only a few minutes after its end. */
export const openHour = (now: number): number => Math.floor((now - PERP_GAP_SETTLE_MS) / HOUR_MS) * HOUR_MS;

const kept = (closes: Closes, now: number): Closes => Object.fromEntries(Object.entries(closes).filter(([hour]) => Number(hour) >= openHour(now) - PERP_GAP_HOURS * HOUR_MS));

/** The record with the closed hours of the perp's price line added. */
export function withPerpLine(record: PerpGapRecord, line: PriceSeries, now: number): PerpGapRecord {
  const perp = { ...record.perp };
  line.c.forEach((close, i) => {
    const hour = line.t0 + i * HOUR_MS;
    if (close !== null && close > 0 && hour < openHour(now)) perp[hour] = close;
  });
  return { ...record, perp: kept(perp, now) };
}

/**
 * The spot candles to ask for, or null when every closed hour was asked. The first time, the whole window; then from the
 * last hour asked, taken again in case it came late.
 */
export function spotWindow(record: PerpGapRecord, now: number): { startTime: number; endTime: number } | null {
  const until = openHour(now);
  if (record.readUntil !== null && record.readUntil >= until) return null;
  const first = until - PERP_GAP_HOURS * HOUR_MS;
  return { startTime: record.readUntil === null ? first : Math.max(first, record.readUntil - HOUR_MS), endTime: until - 1 };
}

export function withSpotCandles(record: PerpGapRecord, candles: readonly unknown[], window: { startTime: number; endTime: number }, now: number): PerpGapRecord {
  const spot = { ...record.spot };
  for (const candle of candles) {
    const { t, c } = (candle ?? {}) as { t?: unknown; c?: unknown };
    const close = Number(c);
    if (typeof t === 'number' && t >= window.startTime && t <= window.endTime && close > 0) spot[t] = close;
  }
  return { ...record, spot: kept(spot, now), readUntil: window.endTime + 1, failedAt: null };
}

/** The name Hyperliquid gives each token's pair against USDC (`@142`), from the spot poller's copy; a token with none is left out. */
export function spotCoins(raw: string | null): Partial<Record<PerpGapId, string>> {
  if (!raw) return {};
  const [meta] = JSON.parse(raw) as [{ tokens?: { name: string; index: number }[]; universe?: { name: string; tokens: number[] }[] }?];
  const coins: Partial<Record<PerpGapId, string>> = {};
  for (const { id, token } of PERP_GAP_PAIRS) {
    const index = meta?.tokens?.find((entry) => entry.name === token)?.index;
    const pair = meta?.universe?.find((entry) => entry.tokens[0] === index && entry.tokens[1] === SPOT_USDC_TOKEN_INDEX);
    if (index !== undefined && pair) coins[id] = pair.name;
  }
  return coins;
}

function pairOf(store: PerpGapStore, id: PerpGapId, token: string, now: number): { pair: PerpGapPair; last: number } | null {
  const record = recordOf(store, id);
  const spot = kept(record.spot, now);
  const perp = kept(record.perp, now);
  const both = Object.keys(spot).filter((hour) => hour in perp).map(Number).sort((a, b) => a - b);
  if (both.length === 0) return null;
  const [t0, last] = [both[0], both[both.length - 1]];
  const hours = Array.from({ length: (last - t0) / HOUR_MS + 1 }, (_, i) => t0 + i * HOUR_MS);
  return { pair: { id, token, t0, spot: hours.map((hour) => spot[hour] ?? null), perp: hours.map((hour) => perp[hour] ?? null) }, last };
}

function recordPart(store: PerpGapStore | null, pairs: ReadonlyArray<{ last: number }>, now: number): Part {
  if (store === null) return missingPart(PERP_GAP_REASON.OFF);
  if (pairs.length === 0) return missingPart(PERP_GAP_REASON.NOT_READ);
  // As old as its most behind pair: the hour a close belongs to ends an hour after it starts.
  const readAt = Math.min(...pairs.map((entry) => entry.last + HOUR_MS));
  const stale = ageStatus(readAt, now, PERP_GAP_STALE_MS) === 'stale';
  const missing = pairs.length < PERP_GAP_PAIRS.length;
  const reasons = [...(missing ? [PERP_GAP_REASON.PAIR_MISSING] : []), ...(stale ? [PERP_GAP_REASON.STALE] : [])];
  return { status: missing ? 'partial' : stale ? 'stale' : 'ok', readAt, source: ['hypedexer', 'hyperliquid'], reasons };
}

/** The answer. `store` null: the switch is off. */
export function buildPerpGap(store: PerpGapStore | null, now: number): SpotPerpGap {
  const pairs = store ? PERP_GAP_PAIRS.flatMap(({ id, token }) => pairOf(store, id, token, now) ?? []) : [];
  return {
    block: blockNeedingAll([recordPart(store, pairs, now)], () => {
      required(store);
      return { pairs: pairs.map((entry) => entry.pair) };
    }),
  };
}
