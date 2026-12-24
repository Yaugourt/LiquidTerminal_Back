import { HIP4_MARKETS_KEY, HIP4_MARKETS_READ_MEMO_MS, HIP4_MARKETS_REDIS_TTL_S, HIP4_MARKETS_STALE_AFTER_MS, HIP4_TEMPLATES_STALE_AFTER_MS } from '../../constants/hip4';
import { hip4MarketsCopySchema, type Hip4MarketsCopy } from '../../contracts/hip4/markets';
import { redisService } from '../../core/redis.service';
import { CopyReader } from '../../utils/copyReader';

/**
 * The market list copy the HIP-4 loop keeps in Redis, as the routes read it (never Hyperliquid), read again at most
 * every 15 seconds per process (`CopyReader`, shared with the HIP-3 section).
 */
export class Hip4MarketsReader extends CopyReader<Hip4MarketsCopy> {
  private static instance: Hip4MarketsReader;

  constructor(store: (key: string) => Promise<string | null> = (key) => redisService.get(key), now: () => number = Date.now) {
    super(
      {
        section: 'HIP-4',
        name: 'markets',
        key: HIP4_MARKETS_KEY,
        memoMs: HIP4_MARKETS_READ_MEMO_MS,
        redisTtlS: HIP4_MARKETS_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = hip4MarketsCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
      },
      store,
      now
    );
  }

  public static getInstance(): Hip4MarketsReader {
    if (!Hip4MarketsReader.instance) Hip4MarketsReader.instance = new Hip4MarketsReader();
    return Hip4MarketsReader.instance;
  }

  /**
   * The ids of the outcomes the list holds, for the routes that used to read `outcomeMeta` themselves. Null unless the
   * copy is fresh (not `stale`) and complete (no row left out as unreadable: a missing id would read as delisted), so
   * the caller falls back to its own read and nothing is ever answered from a copy it should not trust.
   */
  public async freshOutcomeIds(now: number = Date.now()): Promise<number[] | null> {
    const copy = await this.get();
    if (!copy || copy.unreadRows > 0 || now - copy.readAt > HIP4_MARKETS_STALE_AFTER_MS) return null;
    return copy.outcomes.map((outcome) => outcome.id);
  }

  /** The template registry rows, as `outcomeTemplates` lists them, when the copy holds one read less than three hours ago; null otherwise. */
  public async freshTemplateRows(now: number = Date.now()): Promise<unknown[] | null> {
    const copy = await this.get();
    if (!copy?.templates || now - copy.templates.readAt > HIP4_TEMPLATES_STALE_AFTER_MS) return null;
    return copy.templates.rows;
  }
}
