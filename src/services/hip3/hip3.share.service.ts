import { HIP3_SHARE_CONCURRENCY, HIP3_SHARE_KEEP_S, HIP3_SHARE_TIMEOUT_MS, HIP3_SHARE_TTL_S, hip3ShareKey } from '../../constants/hip3';
import { hip3ShareCopySchema, type Hip3ShareCopy } from '../../contracts/hip3/share';
import { redisService } from '../../core/redis.service';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { KeptCopies } from '../perps/perps.kept-copies';
import type { SerializedAnswer } from '../perps/perps.markets';
import type { CategoriesView } from '../perps/perps.reference';
import { PerpsReferenceReader } from '../perps/perps.reference.reader';
import { serializeHip3Figures } from './hip3.answer';
import { buildShareAnswer, buildShareCopy, shareWindow } from './hip3.share';
import { hip3HistoryEnabled } from './hip3.switches';

/** What the answer depends on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface Hip3ShareDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readDayEnds'>;
  /** The category copy the Perpetuals loop keeps; null when there is none. */
  categories: () => Promise<CategoriesView | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip3ShareDeps => ({
  repository: new PerpMarketHourlyRepository(),
  categories: () => PerpsReferenceReader.getInstance().get().then((views) => views.categories, () => null),
  cache: redisService,
  enabled: hip3HistoryEnabled,
  now: Date.now,
});

export type Hip3ShareOutcome =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The history of the section is switched off (`HIP3_HISTORY_ENABLED=false`): the table is not read. */
  | { kind: 'disabled' }
  /** No copy, and the read could not be made now (the one slot is taken, or the query failed). */
  | { kind: 'unavailable' };

/**
 * `GET /hip3/share`, bounded like the Perpetuals histories (`KeptCopies`): the request names nothing, so there is one
 * window and one Redis copy (a second name while there is no category list). The copy is read again once it is 15
 * minutes old, by one read at a time, which ends after 8 s; when no slot is free or the read fails, the last copy is
 * served. No upstream call.
 */
export class Hip3ShareService {
  private static instance: Hip3ShareService;

  private readonly copies: KeptCopies<Hip3ShareCopy>;

  constructor(private readonly deps: Hip3ShareDeps = defaultDeps()) {
    this.copies = new KeptCopies(deps, {
      concurrency: HIP3_SHARE_CONCURRENCY,
      keepS: HIP3_SHARE_KEEP_S,
      parse: (raw) => {
        const parsed = hip3ShareCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'HIP-3 share: the hourly table could not be read',
    });
  }

  public static getInstance(): Hip3ShareService {
    if (!Hip3ShareService.instance) Hip3ShareService.instance = new Hip3ShareService();
    return Hip3ShareService.instance;
  }

  public async get(): Promise<Hip3ShareOutcome> {
    if (!this.deps.enabled()) return { kind: 'disabled' };
    const categories = await this.deps.categories();
    const key = hip3ShareKey(categories !== null);
    const copy = await this.copies.serve(key, HIP3_SHARE_TTL_S, key, {}, async () => new Map([[key, await this.read(categories)]]));
    return copy ? { kind: 'ok', answer: serializeHip3Figures('hip3-share', buildShareAnswer(copy, this.deps.now())) } : { kind: 'unavailable' };
  }

  private async read(categories: CategoriesView | null): Promise<Hip3ShareCopy> {
    const now = this.deps.now();
    const { readFromDay, toDay } = shareWindow(now);
    const rows = await this.deps.repository.readDayEnds(readFromDay, toDay, { timeoutMs: HIP3_SHARE_TIMEOUT_MS });
    // Parsed like a copy read back from Redis, so both serialize in the same key order and give the same ETag.
    return hip3ShareCopySchema.parse(buildShareCopy(rows, now, categories));
  }
}
