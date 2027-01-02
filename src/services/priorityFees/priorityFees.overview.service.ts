import {
  PRIORITY_FEES_BTC,
  PRIORITY_FEES_CADENCE_MS,
  PRIORITY_FEES_CANDLES_FROM_MS,
  PRIORITY_FEES_COPY_TTL_S,
  PRIORITY_FEES_FILLS_LIMIT,
  PRIORITY_FEES_FIRST_READ_WAIT_MS,
  PRIORITY_FEES_GOSSIP_MAX_PAGES,
  PRIORITY_FEES_GOSSIP_OVERLAP_MS,
  PRIORITY_FEES_GOSSIP_PAGE_ROWS,
  PRIORITY_FEES_GOSSIP_WINDOW_MS,
  PRIORITY_FEES_HYPE_SPOT,
  PRIORITY_FEES_OVERVIEW_MEMO_MS,
  PRIORITY_FEES_PAYERS_LIMIT,
  priorityFeesCopyKey,
  type PriorityFeesInput,
} from '../../constants/priorityFees';
import { HypeDexerAnalyticsIndexerClient } from '../../clients/hypedexer/rest/analytics/analytics-indexer.client';
import { HypeDexerFillsClient } from '../../clients/hypedexer/rest/fills/fills.client';
import { HypeDexerHip3Client } from '../../clients/hypedexer/rest/hip3/hip3.client';
import { HypeDexerUsersIndexerClient } from '../../clients/hypedexer/rest/users/users-indexer.client';
import { HyperliquidPriorityFeesClient } from '../../clients/hyperliquid/priorityFees/priorityFees.client';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { foldGossipRows, readCandles, readDaily, readFills, readGossipLive, readPayers, readWindow7d, type GossipHistoryCopy } from './priorityFees.inputs';
import { buildPriorityFeesOverview, hasPriorityFeesData, type Copy, type PriorityFeesInputs } from './priorityFees.overview';
import { PriorityFeesService } from './priorityFees.service';
import { priorityFeesEnabled, priorityFeesLeaderboardEnabled } from './priorityFees.switches';

const DAY_MS = 86_400_000;
const INPUTS: PriorityFeesInput[] = ['series24h', 'window7d', 'daily', 'candles', 'payers24h', 'payers7d', 'fills', 'gossipLive', 'gossipHistory'];
/** The paid rankings of payers, behind their own switch (`PRIORITY_FEES_LEADERBOARD_ENABLED`). */
const PAYERS_INPUTS: PriorityFeesInput[] = ['payers24h', 'payers7d'];

/** Reads one input upstream; given the copy kept (the gossip history renews it rather than reading it whole). */
export type InputReader = (input: PriorityFeesInput, previous: Copy<unknown> | null) => Promise<unknown>;

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface PriorityFeesOverviewDeps {
  load: (input: PriorityFeesInput) => Promise<Copy<unknown> | null>;
  save: (input: PriorityFeesInput, copy: Copy<unknown>) => Promise<void>;
  read: InputReader;
  enabled: () => boolean;
  /** Whether the paid rankings of payers are read. Off, their copies are not loaded either. */
  payersEnabled: () => boolean;
  now: () => number;
}

const parsed = (raw: string | null): Copy<unknown> | null => {
  if (!raw) return null;
  try {
    const copy = JSON.parse(raw) as Copy<unknown>;
    return typeof copy?.readAt === 'number' ? copy : null;
  } catch {
    return null;
  }
};

/** The upstream read of each input, as the copy the blocks are made from. A read that gives nothing usable throws. */
export const readUpstream: InputReader = async (input, previous) => {
  const analytics = HypeDexerAnalyticsIndexerClient.getInstance();
  const nonNull = <T>(value: T | null, what: string): T => {
    if (value === null) throw new Error(`${what}: unreadable answer`);
    return value;
  };
  switch (input) {
    case 'series24h':
      return PriorityFeesService.getInstance().getSeries('24h');
    case 'window7d': {
      const [stats, all] = await Promise.all([analytics.getPriorityFeesStats({ hours: 168 }), analytics.getFillsStats({ hours: 168 }).catch(() => null)]);
      return nonNull(readWindow7d(stats, all), 'window7d');
    }
    case 'daily': {
      const rows = readDaily(await analytics.getPriorityFeesChartDaily());
      if (rows.length === 0) throw new Error('daily: no day');
      return rows;
    }
    case 'candles': {
      const end = Date.now();
      const start = PRIORITY_FEES_CANDLES_FROM_MS;
      const hl = HyperliquidPriorityFeesClient.getInstance();
      const [hype, btc] = await Promise.all([hl.dailyCandles(PRIORITY_FEES_HYPE_SPOT, start, end), hl.dailyCandles(PRIORITY_FEES_BTC, start, end)]);
      return readCandles(hype, btc);
    }
    case 'payers24h':
    case 'payers7d':
      return readPayers(await HypeDexerUsersIndexerClient.getInstance().getLeaderboard({ by: 'priority_fees', hours: input === 'payers24h' ? 24 : 168, limit: PRIORITY_FEES_PAYERS_LIMIT }));
    case 'fills':
      return readFills(await HypeDexerFillsClient.getInstance().getFillsRecent({ has_priority_gas: true, limit: PRIORITY_FEES_FILLS_LIMIT }));
    case 'gossipLive':
      return nonNull(readGossipLive(await HyperliquidPriorityFeesClient.getInstance().gossipStatus()), 'gossipLive');
    case 'gossipHistory':
      return readGossipHistory(previous as Copy<GossipHistoryCopy> | null);
  }
};

/**
 * The stored gossip readings of the last 24 hours: read whole the first time (about 5,300 rows, six pages), then
 * only from a little before the last reading kept, the copy dropping what is older than the window.
 */
async function readGossipHistory(previous: Copy<GossipHistoryCopy> | null): Promise<GossipHistoryCopy> {
  const now = Date.now();
  const keepFrom = now - PRIORITY_FEES_GOSSIP_WINDOW_MS - DAY_MS / 24;
  const last = previous?.data.lastSnapshot ?? null;
  const from = last !== null && last > keepFrom ? last - PRIORITY_FEES_GOSSIP_OVERLAP_MS : keepFrom;
  let copy: GossipHistoryCopy = previous?.data ?? { cycles: {}, lastSnapshot: null };
  const client = HypeDexerHip3Client.getInstance();
  for (let page = 0; page < PRIORITY_FEES_GOSSIP_MAX_PAGES; page++) {
    const rows = await client.getPriorityFeesGossipHistory({
      start_time: new Date(from).toISOString(),
      end_time: new Date(now).toISOString(),
      order: 'ASC',
      limit: PRIORITY_FEES_GOSSIP_PAGE_ROWS,
      offset: page * PRIORITY_FEES_GOSSIP_PAGE_ROWS,
    });
    copy = foldGossipRows(copy, rows, keepFrom);
    if (!Array.isArray(rows) || rows.length < PRIORITY_FEES_GOSSIP_PAGE_ROWS) break;
  }
  return copy;
}

const defaultDeps = (): PriorityFeesOverviewDeps => ({
  load: async (input) => parsed(await redisService.get(priorityFeesCopyKey(input))),
  save: (input, copy) => redisService.set(priorityFeesCopyKey(input), JSON.stringify(copy), PRIORITY_FEES_COPY_TTL_S),
  read: readUpstream,
  enabled: priorityFeesEnabled,
  payersEnabled: priorityFeesLeaderboardEnabled,
  now: Date.now,
});

/** A failed input waits this long: a request comes every few seconds, and each try spends the upstream's weight or credits. */
const RETRY_AFTER_MS = 60_000;

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms).unref?.())]);

/**
 * The answer of `GET /priority-fees/overview`. Each input has a copy in Redis with its read time; a request that finds
 * a copy older than its cadence starts one renewal of it (one at a time per input and process) and answers with the
 * copy it has. Only an input with no copy at all is awaited, for 8 seconds at most. A failed renewal keeps the copy,
 * which turns `stale` past three cadences. The serialized answer is held 10 seconds. The two rankings of payers are read
 * only with `PRIORITY_FEES_LEADERBOARD_ENABLED=true`; without it their blocks are `unavailable` with `PF_PAYERS_OFF`.
 */
export class PriorityFeesOverviewService {
  private static instance: PriorityFeesOverviewService;

  private readonly inFlight = new Map<PriorityFeesInput, Promise<Copy<unknown> | null>>();
  /** When an input last failed: not read again before RETRY_AFTER_MS, however many visitors ask. */
  private readonly failedAt = new Map<PriorityFeesInput, number>();
  private held: { key: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: PriorityFeesOverviewDeps = defaultDeps()) {}

  public static getInstance(): PriorityFeesOverviewService {
    if (!PriorityFeesOverviewService.instance) PriorityFeesOverviewService.instance = new PriorityFeesOverviewService();
    return PriorityFeesOverviewService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const now = this.deps.now();
    const key = Math.floor(now / PRIORITY_FEES_OVERVIEW_MEMO_MS);
    if (this.held?.key === key) return this.held.answer;
    const payersOff = !this.deps.payersEnabled();
    const copies = await Promise.all(INPUTS.map((input) => (payersOff && PAYERS_INPUTS.includes(input) ? null : this.copyOf(input, now))));
    const inputs = Object.fromEntries(INPUTS.map((input, i) => [input, copies[i]])) as unknown as Omit<PriorityFeesInputs, 'now' | 'payersOff'>;
    const overview = buildPriorityFeesOverview({ ...inputs, payersOff, now: this.deps.now() });
    if (!hasPriorityFeesData(overview)) return null;
    const answer = serializeFigures('priority-fees-overview', overview);
    this.held = { key, answer };
    return answer;
  }

  /** The copy of an input, renewed in the background when due, awaited (bounded) when there is none. */
  private async copyOf(input: PriorityFeesInput, now: number): Promise<Copy<unknown> | null> {
    let copy: Copy<unknown> | null = null;
    try {
      copy = await this.deps.load(input);
    } catch (error) {
      logDeduplicator.warn('Priority fees overview: a copy could not be loaded', { input, error: error instanceof Error ? error.message : String(error) });
    }
    if (copy && now - copy.readAt < PRIORITY_FEES_CADENCE_MS[input]) return copy;
    const failed = this.failedAt.get(input);
    if (failed !== undefined && now - failed < RETRY_AFTER_MS) return copy;
    const renewal = this.renew(input, copy);
    if (copy) return copy;
    return withTimeout(renewal, PRIORITY_FEES_FIRST_READ_WAIT_MS);
  }

  private renew(input: PriorityFeesInput, previous: Copy<unknown> | null): Promise<Copy<unknown> | null> {
    const running = this.inFlight.get(input);
    if (running) return running;
    const run = (async () => {
      try {
        const data = await this.deps.read(input, previous);
        const copy: Copy<unknown> = { readAt: this.deps.now(), data };
        await this.deps.save(input, copy);
        this.failedAt.delete(input);
        return copy;
      } catch (error) {
        this.failedAt.set(input, this.deps.now());
        logDeduplicator.warn('Priority fees overview: an input could not be read', { input, error: error instanceof Error ? error.message : String(error) });
        return previous;
      } finally {
        this.inFlight.delete(input);
      }
    })();
    this.inFlight.set(input, run);
    return run;
  }
}
