import {
  HIP4_ODDS_KEEP_S,
  HIP4_ODDS_KEY,
  HIP4_ODDS_LINES,
  HIP4_ODDS_MAX_OUTCOMES,
  HIP4_ODDS_MIN_MOVE,
  HIP4_ODDS_START_SLACK_HOURS,
  HIP4_ODDS_TTL_S,
  HIP4_ODDS_WINDOW_HOURS,
} from '../../constants/hourly-records';
import { hip4OddsCopySchema, type Hip4OddsCopy, type Hip4OddsMovesAnswer } from '../../contracts/hip4/odds-moves';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { redisService } from '../../core/redis.service';
import { Hip4MidHourlyRepository } from '../../repositories/prisma/hip4-mid-hourly.repository';
import { serializeFigures } from '../../utils/serializeFigures';
import { HOUR_MS } from '../perps/perps.history';
import { KeptCopies } from '../perps/perps.kept-copies';
import type { SerializedAnswer } from '../perps/perps.markets';
import { hourStartOf } from '../perps/perps.market-hourly';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { buildHip4OddsMoves } from './hip4.odds-moves';
import { hip4MidHourlyEnabled } from './hip4.switches';

/** The record is written every 10 minutes: past this long without a new row it has stopped. */
const RECORD_STALE_AFTER_MS = 2 * HOUR_MS;

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface Hip4OddsMovesDeps {
  repository: Pick<Hip4MidHourlyRepository, 'readMovers' | 'readSpan'>;
  /** The market list copy and what it says of each outcome. */
  digest: () => Promise<Pick<Hip4DigestRead, 'copy' | 'digest'>>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip4OddsMovesDeps => ({
  repository: new Hip4MidHourlyRepository(),
  digest: () => Hip4DigestService.getInstance().get(),
  cache: redisService,
  enabled: hip4MidHourlyEnabled,
  now: Date.now,
});

const unavailable = (reason: string): Hip4OddsMovesAnswer => ({ block: { status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null } });

/**
 * `GET /hip4/odds-moves`, bounded like the Perpetuals histories (`KeptCopies`): the request names nothing, so there is
 * one Redis copy, read again from the table after 10 minutes by one read at a time. Off with the recorder.
 */
export class Hip4OddsMovesService {
  private static instance: Hip4OddsMovesService;

  private readonly copies: KeptCopies<Hip4OddsCopy>;

  constructor(private readonly deps: Hip4OddsMovesDeps = defaultDeps()) {
    this.copies = new KeptCopies(deps, {
      concurrency: 1,
      keepS: HIP4_ODDS_KEEP_S,
      parse: (raw) => {
        const parsed = hip4OddsCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'HIP-4 odds moves: the hourly table could not be read',
    });
  }

  public static getInstance(): Hip4OddsMovesService {
    if (!Hip4OddsMovesService.instance) Hip4OddsMovesService.instance = new Hip4OddsMovesService();
    return Hip4OddsMovesService.instance;
  }

  public async get(): Promise<SerializedAnswer> {
    return serializeFigures('hip4-odds-moves', await this.answer());
  }

  private async answer(): Promise<Hip4OddsMovesAnswer> {
    if (!this.deps.enabled()) return unavailable(HIP4_REASON.MID_HOURLY_OFF);
    const { copy: list, digest } = await this.deps.digest().catch(() => ({ copy: null, digest: null }));
    if (!list || !digest) return unavailable(HIP4_REASON.MARKETS_NO_COPY);
    const key = HIP4_ODDS_KEY;
    const copy = await this.copies.serve(key, HIP4_ODDS_TTL_S, key, {}, async () => new Map([[key, await this.read(digest.outcomeIds)]]));
    if (!copy) return unavailable(HIP4_REASON.ODDS_NO_READ);
    const now = this.deps.now();
    const stale = now - copy.computedAt > 2 * HIP4_ODDS_TTL_S * 1000 || (copy.lastAt !== null && now - copy.lastAt > RECORD_STALE_AFTER_MS);
    return {
      block: {
        status: stale ? 'stale' : 'ok',
        readAt: copy.lastAt,
        source: ['hyperliquid', 'liquidterminal'],
        reasons: stale ? [HIP4_REASON.ODDS_STALE] : [],
        data: buildHip4OddsMoves(copy, list, digest),
      },
    };
  }

  private async read(open: ReadonlySet<number>): Promise<Hip4OddsCopy> {
    const { repository } = this.deps;
    const now = this.deps.now();
    const { sinceMs, lastAt } = await repository.readSpan();
    // The windows end at the last hour recorded, so no line ends on an hour not written yet.
    const to = hourStartOf(lastAt ?? now);
    const outcomeIds = [...open].sort((a, b) => a - b).slice(0, HIP4_ODDS_MAX_OUTCOMES);
    const windowRead = async (key: keyof typeof HIP4_ODDS_WINDOW_HOURS): Promise<Hip4OddsCopy['windows']['24h']> => {
      const fromMs = to - HIP4_ODDS_WINDOW_HOURS[key] * HOUR_MS;
      if (sinceMs === null || sinceMs > fromMs) return { to, compared: 0, movers: [] };
      const { compared, movers } = await repository.readMovers({
        outcomeIds,
        fromMs,
        toMs: to,
        startByMs: fromMs + HIP4_ODDS_START_SLACK_HOURS[key] * HOUR_MS,
        seenSinceMs: to - HOUR_MS,
        limit: HIP4_ODDS_LINES,
      });
      // A hair under the bound is the bound: the difference of two prices is not exact.
      return { to, compared, movers: movers.filter((mover) => Math.abs(mover.last - mover.first) >= HIP4_ODDS_MIN_MOVE - 1e-9) };
    };
    // One after the other: the pool is shared with the pages' other reads.
    const day = await windowRead('24h');
    const week = await windowRead('7d');
    return { computedAt: now, sinceMs, lastAt, windows: { '24h': day, '7d': week } };
  }
}
