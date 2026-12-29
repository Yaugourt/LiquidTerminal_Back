import {
  HOURLY_RECORD_KEEP_DAYS,
  SPOT_BOOK_HOURS_KEEP_S,
  SPOT_BOOK_HOURS_KEY,
  SPOT_BOOK_HOURS_MIN_HOURS_A_DAY,
  SPOT_BOOK_HOURS_PAIRS,
  SPOT_BOOK_HOURS_TTL_S,
} from '../../../constants/hourly-records';
import { spotBookHoursCopySchema, type SpotBookHoursAnswer, type SpotBookHoursCopy } from '../../../contracts/spot/book-hours';
import { SPOT_REASON } from '../../../contracts/spot/status';
import { redisService } from '../../../core/redis.service';
import { SpotBookHourlyRepository } from '../../../repositories/prisma/spot-book-hourly.repository';
import { serializeFigures } from '../../../utils/serializeFigures';
import { DAY_MS } from '../../perps/perps.history';
import { KeptCopies } from '../../perps/perps.kept-copies';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { spotBookPairs } from '../section/spot.book';
import type { SpotModel } from '../section/spot.model';
import { SpotModelReader } from '../section/spot.model.reader';
import { spotBookHourlyEnabled } from '../section/spot.switches';
import { buildSpotBookHours } from './spot.book-hours';

/** The record is written every 10 minutes: past this long without a new row it has stopped. */
const RECORD_STALE_AFTER_MS = 6 * 3_600_000;

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface SpotBookHoursDeps {
  repository: Pick<SpotBookHourlyRepository, 'readHoursOfDay'>;
  model: () => Promise<SpotModel | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): SpotBookHoursDeps => ({
  repository: new SpotBookHourlyRepository(),
  model: () => SpotModelReader.getInstance().get(),
  cache: redisService,
  enabled: spotBookHourlyEnabled,
  now: Date.now,
});

const unavailable = (reason: string): SpotBookHoursAnswer => ({ block: { status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null } });

/**
 * `GET /spot/book-hours`, bounded like the Perpetuals histories (`KeptCopies`): the request names nothing, so there is
 * one Redis copy, read again from the table after an hour by one read at a time. Off with the recorder.
 */
export class SpotBookHoursService {
  private static instance: SpotBookHoursService;

  private readonly copies: KeptCopies<SpotBookHoursCopy>;

  constructor(private readonly deps: SpotBookHoursDeps = defaultDeps()) {
    this.copies = new KeptCopies(deps, {
      concurrency: 1,
      keepS: SPOT_BOOK_HOURS_KEEP_S,
      parse: (raw) => {
        const parsed = spotBookHoursCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Spot book hours: the hourly table could not be read',
    });
  }

  public static getInstance(): SpotBookHoursService {
    if (!SpotBookHoursService.instance) SpotBookHoursService.instance = new SpotBookHoursService();
    return SpotBookHoursService.instance;
  }

  public async get(): Promise<SerializedAnswer> {
    return serializeFigures('spot-book-hours', await this.answer());
  }

  private async answer(): Promise<SpotBookHoursAnswer> {
    if (!this.deps.enabled()) return unavailable(SPOT_REASON.BOOK_HOURLY_OFF);
    const model = await this.deps.model().catch(() => null);
    if (!model) return unavailable(SPOT_REASON.MARKET_NO_COPY);
    const key = SPOT_BOOK_HOURS_KEY;
    const copy = await this.copies.serve(key, SPOT_BOOK_HOURS_TTL_S, key, {}, async () => new Map([[key, await this.read(model)]]));
    if (!copy) return unavailable(SPOT_REASON.BOOK_HOURS_NO_READ);
    const now = this.deps.now();
    const stale = now - copy.computedAt > 2 * SPOT_BOOK_HOURS_TTL_S * 1000 || (copy.pairs.some((pair) => pair.lastAt !== null) && now - Math.max(...copy.pairs.map((pair) => pair.lastAt ?? 0)) > RECORD_STALE_AFTER_MS);
    const readAt = Math.max(0, ...copy.pairs.map((pair) => pair.lastAt ?? 0));
    return {
      block: {
        status: stale ? 'stale' : 'ok',
        readAt: readAt === 0 ? null : readAt,
        // A book Hyperliquid fails on is read through the data indexer's relay.
        source: ['hyperliquid', 'hypedexer', 'liquidterminal'],
        reasons: stale ? [SPOT_REASON.BOOK_HOURS_STALE] : [],
        data: buildSpotBookHours(copy, model),
      },
    };
  }

  private async read(model: SpotModel): Promise<SpotBookHoursCopy> {
    const now = this.deps.now();
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const coins = spotBookPairs(model)
      .slice(0, SPOT_BOOK_HOURS_PAIRS)
      .map((pair) => pair.coin);
    const rows = await this.deps.repository.readHoursOfDay(coins, today - HOURLY_RECORD_KEEP_DAYS * DAY_MS, today, SPOT_BOOK_HOURS_MIN_HOURS_A_DAY);
    const byCoin = new Map(rows.map((row) => [row.coin, row]));
    return { computedAt: now, pairs: coins.map((coin) => byCoin.get(coin) ?? { coin, sinceMs: null, lastAt: null, days: 0, hours: [] }) };
  }
}
