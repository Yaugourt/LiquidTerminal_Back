import type { z } from 'zod';
import {
  PERPS_CAPS_KEY,
  PERPS_CAPS_REDIS_TTL_S,
  PERPS_CATEGORIES_KEY,
  PERPS_CATEGORIES_REDIS_TTL_S,
  PERPS_LIMITS_KEY,
  PERPS_LIMITS_REDIS_TTL_S,
} from '../../constants/perps.cache';
import { capsCopySchema, categoriesCopySchema, limitsCopySchema } from '../../contracts/perps/reference';
import { redisService } from '../../core/redis.service';
import { SingleFlight } from '../../utils/singleFlight';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { capsViewOf, categoriesViewOf, limitsViewOf, type CapsView, type CategoriesView, type LimitsView } from './perps.reference';

/** The copies in Redis are read again at most this often: caps move by an act of a deployer, categories a few times a week. */
export const REFERENCE_READ_MEMO_MS = 60_000;

/** The reference copies as they are read; each is null when there is none. The snapshot takes the first two, the Open interest tab the third. */
export interface ReferenceViews {
  caps: CapsView | null;
  categories: CategoriesView | null;
  limits: LimitsView | null;
}

/** Reads the keys of the loops' copies, in order; `null` when Redis cannot be read at all. */
export type ReferenceStore = (keys: string[]) => Promise<(string | null)[] | null>;

function parseCopy<T>(raw: string | null | undefined, schema: z.ZodType<T>, name: string): T | null {
  if (!raw) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    logDeduplicator.warn('Perps reference: the copy in Redis is not what the loop writes, ignored', { copy: name });
  } catch {
    logDeduplicator.warn('Perps reference: the copy in Redis could not be parsed, ignored', { copy: name });
  }
  return null;
}

/**
 * The caps, categories and limits copies the loops keep in Redis (never an upstream
 * call), read at most every minute per process however many snapshots ask. A
 * read that fails keeps the last views until the copies they came from would
 * have left Redis (an hour for caps and limits, six for categories). A view is null when
 * its copy is missing or not what this version writes.
 */
export class PerpsReferenceReader {
  private static instance: PerpsReferenceReader;

  private held: { views: ReferenceViews; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly store: ReferenceStore = (keys) => redisService.mget(keys),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): PerpsReferenceReader {
    if (!PerpsReferenceReader.instance) PerpsReferenceReader.instance = new PerpsReferenceReader();
    return PerpsReferenceReader.instance;
  }

  public async get(): Promise<ReferenceViews> {
    const held = this.held;
    const age = held ? this.now() - held.at : -1;
    if (held && age >= 0 && age < REFERENCE_READ_MEMO_MS) return held.views;
    return this.flight.run('reference', () => this.refresh());
  }

  private async refresh(): Promise<ReferenceViews> {
    const now = this.now();
    let stored: (string | null)[] | null = null;
    try {
      stored = await this.store([PERPS_CAPS_KEY, PERPS_CATEGORIES_KEY, PERPS_LIMITS_KEY]);
    } catch {
      stored = null;
    }
    if (stored === null) {
      // Redis cannot be read: what is held is served while the copy it came from would still be in Redis.
      const held = this.held?.views ?? { caps: null, categories: null, limits: null };
      const views: ReferenceViews = {
        caps: held.caps && now - held.caps.readAt <= PERPS_CAPS_REDIS_TTL_S * 1000 ? held.caps : null,
        categories: held.categories && now - held.categories.readAt <= PERPS_CATEGORIES_REDIS_TTL_S * 1000 ? held.categories : null,
        limits: held.limits && now - held.limits.readAt <= PERPS_LIMITS_REDIS_TTL_S * 1000 ? held.limits : null,
      };
      this.held = { views, at: now };
      return views;
    }
    const caps = parseCopy(stored[0], capsCopySchema, 'caps');
    const categories = parseCopy(stored[1], categoriesCopySchema, 'categories');
    const limits = parseCopy(stored[2], limitsCopySchema, 'limits');
    const views: ReferenceViews = { caps: caps && capsViewOf(caps), categories: categories && categoriesViewOf(categories), limits: limits && limitsViewOf(limits) };
    this.held = { views, at: now };
    return views;
  }
}
