import { NEW_MARKET_DAYS, NEW_MARKET_SETTLE_MS, NEW_MARKET_VOLUME_RETRY, NEW_MARKET_VOLUME_STALE_MS, type NewMarketDay } from '../../constants/hip3.new-market-volume';
import { HIP3_HISTORY_DAY_END_HOUR } from '../../constants/hip3';
import { NEW_MARKET_VOLUME_REASON, type Hip3NewMarketVolume, type NewMarket } from '../../contracts/hip3/new-market-volume';
import type { PerpsSource } from '../../contracts/perps/status';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { DAY_MS, HOUR_MS } from '../perps/perps.history';

/* The record of new markets' volume, pure: which days are due, where each comes from, and the answer. Days are UTC. */

/** A day found: its dollars (null: the source holds no figure for it) and the source. */
export interface NewMarketPoint {
  usd: number | null;
  from: 'table' | 'candle';
}

export interface NewMarketRecord {
  /** 00:00 UTC of the day of listing. */
  listed: number;
  points: Partial<Record<`${NewMarketDay}`, NewMarketPoint>>;
  /** Reads in a row that were not answered, and when the last one was. */
  fails: number;
  failedAt: number | null;
}

export interface NewMarketStore {
  markets: Record<string, NewMarketRecord>;
  /** The last look that had the list of listings. */
  checkedAt: number | null;
}

export const emptyNewMarketStore = (): NewMarketStore => ({ markets: {}, checkedAt: null });

/** A successful registration, as the registrations digest gives it (newest first or not). */
export interface Listing {
  market: string;
  dex: string | null;
  status: 'ok' | 'failed';
  time: number;
}

/** The record with the markets the listings name that it does not hold. A market's day of listing is written once. */
export function withListings(store: NewMarketStore, listings: readonly Listing[]): NewMarketStore {
  const first = new Map<string, number>();
  for (const row of listings) {
    if (row.status !== 'ok' || row.dex === null || store.markets[row.market]) continue;
    first.set(row.market, Math.min(row.time, first.get(row.market) ?? row.time));
  }
  const added = [...first].map(([market, time]) => [market, { listed: Math.floor(time / DAY_MS) * DAY_MS, points: {}, fails: 0, failedAt: null }]);
  return added.length === 0 ? store : { ...store, markets: { ...store.markets, ...(Object.fromEntries(added) as Record<string, NewMarketRecord>) } };
}

/** A day of a market that is over and not looked up yet. */
export interface DueDay {
  market: string;
  day: NewMarketDay;
  /** 00:00 UTC of it. */
  start: number;
}

export function dueDays(store: NewMarketStore, now: number): DueDay[] {
  const due: DueDay[] = [];
  for (const [market, record] of Object.entries(store.markets)) {
    for (const day of NEW_MARKET_DAYS) {
      const start = record.listed + day * DAY_MS;
      if (!record.points[`${day}`] && now >= start + DAY_MS + NEW_MARKET_SETTLE_MS) due.push({ market, day, start });
    }
  }
  return due;
}

/** The hour of our table that stands for a day: its 24 h volume at 23:00 is the day's, within the hour. */
export const dayEndHour = (start: number): number => start + HIP3_HISTORY_DAY_END_HOUR * HOUR_MS;

function withPoints(store: NewMarketStore, found: ReadonlyArray<{ market: string; day: NewMarketDay; point: NewMarketPoint }>): NewMarketStore {
  if (found.length === 0) return store;
  const markets = { ...store.markets };
  for (const { market, day, point } of found) markets[market] = { ...markets[market], points: { ...markets[market].points, [`${day}`]: point } };
  return { ...store, markets };
}

/** The due days our table holds. `volumes` is by `tableKey`. */
export const tableKey = (market: string, hourMs: number): string => `${market}|${hourMs}`;
export function fromTable(store: NewMarketStore, due: readonly DueDay[], volumes: ReadonlyMap<string, number>): NewMarketStore {
  return withPoints(
    store,
    due.flatMap(({ market, day, start }) => {
      const usd = volumes.get(tableKey(market, dayEndHour(start)));
      return usd === undefined ? [] : [{ market, day, point: { usd: Math.round(usd), from: 'table' as const } }];
    })
  );
}

/** The candles to ask for one market: from its first due day to the end of its last. */
export const marketWindow = (due: readonly DueDay[]): { startTime: number; endTime: number } => ({
  startTime: Math.min(...due.map((entry) => entry.start)),
  endTime: Math.max(...due.map((entry) => entry.start)) + DAY_MS - 1,
});

/** Whether a market may be read: at once, or once the wait after its last failure is over. */
export function mayRead({ fails, failedAt }: NewMarketRecord, now: number): boolean {
  return failedAt === null || now - failedAt >= Math.min(NEW_MARKET_VOLUME_RETRY.firstMs * 2 ** (fails - 1), NEW_MARKET_VOLUME_RETRY.maxMs);
}

const withRecord = (store: NewMarketStore, market: string, change: Partial<NewMarketRecord>): NewMarketStore => ({
  ...store,
  markets: { ...store.markets, [market]: { ...store.markets[market], ...change } },
});

/**
 * The due days of one market from the answer of its day candles. A day with no candle is recorded without a figure, and
 * not asked again: Hyperliquid answered that there is none.
 */
export function fromCandles(store: NewMarketStore, due: readonly DueDay[], candles: readonly unknown[]): NewMarketStore {
  const days = new Map<number, number>();
  for (const candle of candles) {
    const { t, c, v } = (candle ?? {}) as { t?: unknown; c?: unknown; v?: unknown };
    const usd = Number(c) * Number(v);
    if (typeof t === 'number' && Number.isFinite(usd) && usd >= 0) days.set(Math.floor(t / DAY_MS) * DAY_MS, Math.round(usd));
  }
  return withPoints(
    withRecord(store, due[0].market, { fails: 0, failedAt: null }),
    due.map(({ market, day, start }) => ({ market, day, point: { usd: days.get(start) ?? null, from: 'candle' as const } }))
  );
}

/** A read that was not answered: counted, and the market waits. No day is recorded, however many times it fails. */
export function withFailure(store: NewMarketStore, market: string, now: number): NewMarketStore {
  return withRecord(store, market, { fails: store.markets[market].fails + 1, failedAt: now });
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function recordPart(store: NewMarketStore | null, rows: readonly NewMarket[], pending: number, sources: PerpsSource[], now: number): Part {
  if (store === null) return missingPart(NEW_MARKET_VOLUME_REASON.OFF);
  if (store.checkedAt === null || rows.length === 0) return missingPart(NEW_MARKET_VOLUME_REASON.NOT_READ);
  const stale = ageStatus(store.checkedAt, now, NEW_MARKET_VOLUME_STALE_MS) === 'stale';
  const reasons = [...(pending > 0 ? [NEW_MARKET_VOLUME_REASON.FILLING] : []), ...(stale ? [NEW_MARKET_VOLUME_REASON.STALE] : [])];
  return { status: pending > 0 ? 'partial' : stale ? 'stale' : 'ok', readAt: store.checkedAt, source: sources, reasons };
}

/** The answer. `store` null: the switch is off. */
export function buildNewMarketVolume(store: NewMarketStore | null, now: number): Hip3NewMarketVolume {
  const records = Object.entries(store?.markets ?? {}).sort(([a, x], [b, y]) => x.listed - y.listed || a.localeCompare(b));
  const rows: NewMarket[] = records
    .map(([id, record]) => ({
      id,
      listed: day(record.listed),
      d1: record.points['1']?.usd ?? null,
      d7: record.points['7']?.usd ?? null,
      d30: record.points['30']?.usd ?? null,
      d90: record.points['90']?.usd ?? null,
    }))
    .filter((row) => row.d1 !== null || row.d7 !== null || row.d30 !== null || row.d90 !== null);
  const points = records.flatMap(([, record]) => Object.values(record.points)).filter((point) => point.usd !== null);
  const fromTableCount = points.filter((point) => point.from === 'table').length;
  const pending = store ? dueDays(store, now).length : 0;
  const sources: PerpsSource[] = ['hyperliquid', ...(fromTableCount > 0 ? (['liquidterminal'] as const) : [])];
  const part = recordPart(store, rows, pending, sources, now);
  return {
    block: blockNeedingAll([part], () => {
      required(store);
      return { markets: rows, pending, fromTable: fromTableCount, fromCandles: points.length - fromTableCount };
    }),
  };
}
