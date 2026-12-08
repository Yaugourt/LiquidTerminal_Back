import {
  ORDER_FLOW_CLOSED_EVERY_MS,
  ORDER_FLOW_CLOSED_KEY,
  ORDER_FLOW_CLOSED_LOCK,
  ORDER_FLOW_CLOSED_REDIS_TTL_S,
  ORDER_FLOW_MAX_DURATION_S,
  ORDER_FLOW_PNL_EVERY_MS,
  ORDER_FLOW_PNL_KEY,
  ORDER_FLOW_PNL_LOCK,
  ORDER_FLOW_PNL_REDIS_TTL_S,
  ORDER_FLOW_WINDOWS_MS,
} from '../../constants/perps.order-flow';
import {
  closedCopySchema,
  pnlCopySchema,
  type ClosedCopy,
  type ClosedSummary,
  type PnlCopy,
} from '../../contracts/perps/order-flow';
import { HypeDexerCompletedTradesClient } from '../../clients/hypedexer/rest/completed-trades/completed-trades.client';
import { enabledOnlyIfTrueEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { isPerpCoin } from '../../utils/twap-coin';
import { IndexerOverviewService } from '../indexer/indexer-overview.service';
import { ReferenceLoop, REFERENCE_TICK_MS, type ReferenceLoopDeps } from './perps.reference.service';
import { PerpsFillsFeedService } from './perps.fills-feed.service';

/*
 * The two slow reads of the Order flow tab: the completed-trades summary (R-OF2, every 5 minutes) and the daily
 * result of the last 10 days (R-OF3, every 6 hours, off until its billing is measured). Each is a reference loop:
 * one writer across instances (a distributed lock), a copy in Redis, the last copy kept when a pass fails.
 */

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** The payload of a provider answer: the object itself or the one under `data`. */
function payload(answer: unknown): unknown {
  const body = record(answer);
  return body && 'data' in body ? body.data : answer;
}

/**
 * The completed-trades summary of one window as the page shows it. Null when the answer is not a summary (no
 * trade count or no result): the pass then keeps the window's previous copy. A duration over a year is not a
 * duration of a closed trade (the provider's all-time figure was 391 years) and becomes null.
 */
export function parseClosedSummary(answer: unknown): ClosedSummary | null {
  const data = record(payload(answer));
  if (!data) return null;
  const totalTrades = finite(data.total_trades);
  const totalPnlUsd = finite(data.total_pnl);
  if (totalTrades === null || totalPnlUsd === null) return null;
  const breakdown = Array.isArray(data.direction_breakdown) ? data.direction_breakdown : [];
  const side = (name: string): { count: number; pnlUsd: number } => {
    const row = breakdown.map(record).find((entry) => entry?.direction === name);
    return { count: Math.round(finite(row?.count) ?? 0), pnlUsd: finite(row?.total_pnl) ?? 0 };
  };
  const long = side('long');
  const short = side('short');
  const duration = finite(data.avg_duration_s);
  const topCoins = (Array.isArray(data.top_coins) ? data.top_coins : [])
    .map(record)
    .flatMap((row) => {
      const coin = row?.coin;
      const trades = finite(row?.trade_count);
      const pnl = finite(row?.total_pnl);
      const volume = finite(row?.total_volume);
      return typeof coin === 'string' && trades !== null && pnl !== null && volume !== null && isPerpCoin(coin)
        ? [{ coin, trades: Math.round(trades), pnlUsd: pnl, volumeUsd: volume }]
        : [];
    });
  const directional = long.count + short.count;
  return {
    totalTrades: Math.round(totalTrades),
    totalPnlUsd,
    totalFeesUsd: finite(data.total_fees) ?? 0,
    totalVolumeUsd: finite(data.total_volume) ?? 0,
    avgPnlPct: finite(data.avg_pnl_pct),
    avgDurationS: duration !== null && duration >= 0 && duration <= ORDER_FLOW_MAX_DURATION_S ? duration : null,
    long,
    short,
    longShare: directional > 0 ? long.count / directional : null,
    topCoins,
  };
}

/** The reads of the closed-trades loop: one summary per window, from the provider. */
export interface ClosedReads {
  summary(params: { start_time?: string }): Promise<unknown>;
}

/**
 * One pass of the closed-trades loop: the last 24 hours (trades closed since `now - 24 h`) and all time, two
 * calls in parallel (3 credits each by the `2 + ceil(rows / 10)` rule, the answer being one row). A window that
 * cannot be read keeps its previous copy; both failing fails the pass.
 */
export function closedReader(reads: ClosedReads = { summary: (params) => HypeDexerCompletedTradesClient.getInstance().getSummary(params) }): (previous: ClosedCopy | null, now: number) => Promise<ClosedCopy> {
  return async (previous, now) => {
    const since = new Date(now - ORDER_FLOW_WINDOWS_MS['24h']).toISOString();
    const [day, all] = await Promise.allSettled([reads.summary({ start_time: since }), reads.summary({})]);
    const read = (result: PromiseSettledResult<unknown>, kept: ClosedCopy['windows']['24h']): ClosedCopy['windows']['24h'] => {
      if (result.status === 'rejected') return kept;
      const summary = parseClosedSummary(result.value);
      return summary ? { readAt: now, summary } : kept;
    };
    const windows = { '24h': read(day, previous?.windows['24h'] ?? null), all: read(all, previous?.windows.all ?? null) };
    const fresh = [windows['24h']?.readAt, windows.all?.readAt].filter((at) => at === now);
    if (fresh.length === 0) {
      const failure = [day, all].find((result): result is PromiseRejectedResult => result.status === 'rejected');
      throw failure?.reason instanceof Error ? failure.reason : new Error('The completed-trades summary answered no usable figure');
    }
    return { readAt: now, windows };
  };
}

/**
 * The daily result of the last 10 days as the page shows it: per UTC day the sum over perpetual markets and the
 * number of markets with a row, per market the 10-day sum. The day of `readAt` is flagged `partial` (still in
 * progress). Null when the answer holds no usable row.
 */
export function parsePnl(answer: unknown, readAt: number): PnlCopy | null {
  const rows = payload(answer);
  if (!Array.isArray(rows)) return null;
  const today = new Date(readAt).toISOString().slice(0, 10);
  const days = new Map<string, { pnl: number; markets: number }>();
  const coins = new Map<string, number>();
  let used = 0;
  for (const raw of rows) {
    const row = record(raw);
    const date = row?.date;
    const coin = row?.coin;
    const pnl = finite(row?.pnl);
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(date) || typeof coin !== 'string' || pnl === null || !isPerpCoin(coin)) continue;
    const day = date.slice(0, 10);
    const entry = days.get(day) ?? { pnl: 0, markets: 0 };
    entry.pnl += pnl;
    entry.markets += 1;
    days.set(day, entry);
    coins.set(coin, (coins.get(coin) ?? 0) + pnl);
    used++;
  }
  if (used === 0) return null;
  return {
    readAt,
    rows: used,
    days: [...days]
      .map(([date, d]) => ({ date, pnlUsd: d.pnl, markets: d.markets, partial: date >= today }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    coins: [...coins].map(([coin, pnlUsd]) => ({ coin, pnlUsd })).sort((a, b) => a.coin.localeCompare(b.coin)),
  };
}

/** One pass of the daily-result loop; throws when the answer holds no usable row, so the last copy stays. */
export function pnlReader(read: () => Promise<unknown> = () => IndexerOverviewService.getInstance().getDailyPnl10d()): (previous: PnlCopy | null, now: number) => Promise<PnlCopy> {
  return async (_previous, now) => {
    const copy = parsePnl(await read(), now);
    if (!copy) throw new Error('daily-pnl-10d answered no usable row');
    return copy;
  };
}

/**
 * The two slow loops of the Order flow tab, registered with the client initializer (`startPolling` /
 * `stopPolling`).
 *
 * - R-OF2 (closed trades, every 5 minutes) runs with the tab (`PERPS_ORDER_FLOW_ENABLED`, on by default).
 * - R-OF3 (daily result, every 6 hours) runs only with `PERPS_ORDER_FLOW_DAILY_PNL_ENABLED=true`: its billing
 *   (about 3,250 rows, 330 credits a read if billed by the row) has not been measured. Off, it makes no call and
 *   the block says why.
 */
export class PerpsOrderFlowLoopsService {
  private static instance: PerpsOrderFlowLoopsService;

  private readonly closed: ReferenceLoop<ClosedCopy>;
  private readonly pnl: ReferenceLoop<PnlCopy>;

  constructor(deps?: ReferenceLoopDeps, reads?: { closed?: ReturnType<typeof closedReader>; pnl?: ReturnType<typeof pnlReader> }) {
    this.closed = new ReferenceLoop<ClosedCopy>(
      {
        name: 'order-flow-closed',
        redisKey: ORDER_FLOW_CLOSED_KEY,
        lockKey: ORDER_FLOW_CLOSED_LOCK,
        everyMs: ORDER_FLOW_CLOSED_EVERY_MS,
        redisTtlS: ORDER_FLOW_CLOSED_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = closedCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
        read: reads?.closed ?? closedReader(),
      },
      deps
    );
    this.pnl = new ReferenceLoop<PnlCopy>(
      {
        name: 'order-flow-pnl',
        redisKey: ORDER_FLOW_PNL_KEY,
        lockKey: ORDER_FLOW_PNL_LOCK,
        everyMs: ORDER_FLOW_PNL_EVERY_MS,
        redisTtlS: ORDER_FLOW_PNL_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = pnlCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
        read: reads?.pnl ?? pnlReader(),
      },
      deps
    );
  }

  public static getInstance(): PerpsOrderFlowLoopsService {
    if (!PerpsOrderFlowLoopsService.instance) PerpsOrderFlowLoopsService.instance = new PerpsOrderFlowLoopsService();
    return PerpsOrderFlowLoopsService.instance;
  }

  /** The daily result is read only when this switch is on (off by default). */
  public static dailyPnlEnabled(): boolean {
    return enabledOnlyIfTrueEnv('PERPS_ORDER_FLOW_DAILY_PNL_ENABLED');
  }

  /** Starts the loops; a no-op when `PERPS_ORDER_FLOW_ENABLED=false`. The daily-result loop starts only with its own switch. */
  public startPolling(): void {
    if (!PerpsFillsFeedService.enabled()) {
      logDeduplicator.info('Perps order flow disabled (PERPS_ORDER_FLOW_ENABLED=false)');
      return;
    }
    this.closed.start();
    if (PerpsOrderFlowLoopsService.dailyPnlEnabled()) this.pnl.start();
    logDeduplicator.info('Perps order flow reads started', {
      closedEveryS: ORDER_FLOW_CLOSED_EVERY_MS / 1000,
      dailyPnl: PerpsOrderFlowLoopsService.dailyPnlEnabled(),
      tickS: REFERENCE_TICK_MS / 1000,
    });
  }

  public stopPolling(): void {
    this.closed.stop();
    this.pnl.stop();
  }
}
