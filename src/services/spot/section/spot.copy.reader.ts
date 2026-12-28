import { z } from 'zod';
import { SPOT_BOOKS_KEY, SPOT_COPY_MEMO_MS, SPOT_HOLDER_CHECKS_KEY, SPOT_DAILY_KEY, SPOT_REGISTRY_KEY, SPOT_SALES_KEY } from '../../../constants/spot';
import {
  spotBooksCopySchema,
  spotDailyCopySchema,
  spotHolderChecksSchema,
  spotRegistrySchema,
  type SpotBooksCopy,
  type SpotDailyCopy,
  type SpotHolderChecks,
  type SpotRegistry,
} from '../../../contracts/spot/copies';
import { redisService } from '../../../core/redis.service';
import type { AuctionInfo } from '../../../types/auction.types';
import { logDeduplicator } from '../../../utils/logDeduplicator';

/** A stored copy as this version writes it, or null. */
export function parseCopy<T>(raw: string | null, schema: z.ZodType<T>): T | null {
  if (!raw) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * One copy of a section loop, for the routes: read again at most every 15 seconds, parsed only when it changed. The
 * loop may run on another instance, so Redis is the only source.
 */
export class SpotCopyReader<T> {
  private held: { raw: string | null; value: T | null; at: number } | null = null;

  constructor(
    private readonly key: string,
    private readonly schema: z.ZodType<T>,
    private readonly store: (key: string) => Promise<string | null> = (name) => redisService.get(name),
    private readonly now: () => number = Date.now
  ) {}

  public async get(): Promise<T | null> {
    const now = this.now();
    if (this.held && now - this.held.at < SPOT_COPY_MEMO_MS) return this.held.value;
    try {
      const raw = await this.store(this.key);
      const value = this.held && this.held.raw === raw ? this.held.value : parseCopy(raw, this.schema);
      this.held = { raw, value, at: now };
    } catch (error) {
      logDeduplicator.warn('Spot: a copy could not be read, the last one is kept', { key: this.key, error: error instanceof Error ? error.message : String(error) });
    }
    return this.held?.value ?? null;
  }
}

export const spotRegistryReader = new SpotCopyReader<SpotRegistry>(SPOT_REGISTRY_KEY, spotRegistrySchema);
export const spotHolderChecksReader = new SpotCopyReader<SpotHolderChecks>(SPOT_HOLDER_CHECKS_KEY, spotHolderChecksSchema);
export const spotDailyReader = new SpotCopyReader<SpotDailyCopy>(SPOT_DAILY_KEY, spotDailyCopySchema);
export const spotBooksReader = new SpotCopyReader<SpotBooksCopy>(SPOT_BOOKS_KEY, spotBooksCopySchema);
/** What is read of one past sale of a deploy slot, as the Hypurrscan client keeps the list. */
const salesSchema: z.ZodType<AuctionInfo[]> = z.array(z.object({ time: z.number(), deployer: z.string(), name: z.string(), deployGas: z.string() }));
export const spotSalesReader = new SpotCopyReader<AuctionInfo[]>(SPOT_SALES_KEY, salesSchema);
