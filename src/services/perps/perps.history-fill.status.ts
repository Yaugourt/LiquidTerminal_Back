import { historyFillStatusKey } from '../../constants/perps.history-fill';
import { historyFillSchema, type HistoryFill, type HistoryFillKind } from '../../contracts/perps/history-fill';
import { redisService } from '../../core/redis.service';

/** Where a fill stores its progress. Redis by default; the tests give a fake. */
type StatusCache = Pick<typeof redisService, 'get' | 'set'>;

/**
 * The progress of a fill as the job stores it: one small JSON text per fill, so that the instance that runs the fill
 * and the instances that serve the pages agree. Written by the job only; the pages read it through `HistoryFillReader`.
 */
export class HistoryFillStatusStore {
  constructor(private readonly cache: StatusCache = redisService) {}

  public async write(status: HistoryFill, ttlS: number): Promise<void> {
    await this.cache.set(historyFillStatusKey(status.kind), JSON.stringify(status), ttlS);
  }

  /** The stored status, or null when there is none or it is not what the job writes. */
  public async read(kind: HistoryFillKind): Promise<HistoryFill | null> {
    const raw = await this.cache.get(historyFillStatusKey(kind));
    if (!raw) return null;
    try {
      const parsed = historyFillSchema.safeParse(JSON.parse(raw));
      return parsed.success && parsed.data.kind === kind ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
