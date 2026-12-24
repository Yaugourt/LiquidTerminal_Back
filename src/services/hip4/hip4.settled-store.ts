import {
  HIP4_SETTLED_DAYS_KEY,
  HIP4_SETTLED_HEAD_KEY,
  HIP4_SETTLED_ROWS_KEY_PREFIX,
  HIP4_SETTLED_ROWS_MAX,
  HIP4_SETTLED_TRACKER_KEY,
  HIP4_SETTLED_TTL_S,
} from '../../constants/hip4';
import {
  hip4SettledChunkSchema,
  hip4SettledDaysCopySchema,
  hip4SettledHeadSchema,
  hip4SettledTrackerSchema,
  type Hip4SettledHead,
  type Hip4SettledTracker,
} from '../../contracts/hip4/settled-store';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { Hip4SettledBook } from './hip4.settled-book';

/** The two things the store asks of Redis. Both reject when it cannot be asked: "nothing stored" and "not read" must never look alike. */
export interface Hip4SettledIo {
  read: (keys: string[]) => Promise<(string | null)[]>;
  /** All of it or none of it. */
  write: (set: Array<[key: string, value: string]>, remove: string[], ttlS: number) => Promise<void>;
}

function healthyClient() {
  if (!redisService.isHealthy()) throw new Error('Redis is not reachable');
  return redisService.getClient();
}

export const redisSettledIo: Hip4SettledIo = {
  read: async (keys) => (keys.length === 0 ? [] : healthyClient().mget(...keys)),
  write: async (set, remove, ttlS) => {
    const transaction = healthyClient().multi();
    for (const [key, value] of set) transaction.set(key, value, 'EX', ttlS);
    if (remove.length > 0) transaction.del(...remove);
    const replies = await transaction.exec();
    const failed = replies === null ? new Error('the transaction was dropped') : replies.find(([error]) => error !== null)?.[0];
    if (failed) throw failed;
  },
};

/** What a writer says of the store besides its rows. */
export type Hip4SettledState = Pick<Hip4SettledHead, 'listedAt' | 'followedSince' | 'gaps' | 'seeded' | 'providerAt'>;

function parsed<T>(raw: string | null, schema: { safeParse: (value: unknown) => { success: boolean; data?: T } }, what: string): T | null {
  if (raw === null) return null;
  try {
    const result = schema.safeParse(JSON.parse(raw));
    if (result.success) return result.data as T;
  } catch {
    // Said below, as for a copy of another shape.
  }
  logDeduplicator.warn(`HIP-4 settled: ${what} in Redis is not what the tracker writes, ignored`);
  return null;
}

/**
 * The results in Redis, and this process's copy of them in RAM. `sync` reads the head and only the days whose version
 * changed; `save` writes the days that changed, the counts, the tracker state and the head in one transaction, so a
 * restart finds them agreeing.
 */
export class Hip4SettledStore {
  private held = new Hip4SettledBook();
  private head: Hip4SettledHead | null = null;
  private versions = new Map<string, number>();
  private daysVersion = -1;

  constructor(
    private readonly io: Hip4SettledIo = redisSettledIo,
    private readonly now: () => number = Date.now
  ) {}

  public get book(): Hip4SettledBook {
    return this.held;
  }

  /** The head this process's copy is at: it changes with every write, its own or another's. */
  public get mark(): string {
    return this.head ? `${this.head.revision}:${this.head.savedAt}` : 'none';
  }

  /** Brings the book up to what Redis holds and returns the head; null when nothing was ever written. Rejects when Redis cannot be read. */
  public async sync(): Promise<Hip4SettledHead | null> {
    const [raw] = await this.io.read([HIP4_SETTLED_HEAD_KEY]);
    const head = parsed<Hip4SettledHead>(raw, hip4SettledHeadSchema, 'the head');
    if (!head) {
      this.forget();
      return null;
    }
    if (this.head && this.head.revision === head.revision && this.head.savedAt === head.savedAt) return this.head;

    const changed = Object.keys(head.chunks).filter((day) => this.versions.get(day) !== head.chunks[day]);
    const keys = changed.map((day) => HIP4_SETTLED_ROWS_KEY_PREFIX + day);
    const newCounts = head.daysVersion !== this.daysVersion;
    if (newCounts) keys.push(HIP4_SETTLED_DAYS_KEY);
    const values = await this.io.read(keys);

    for (const day of this.versions.keys()) if (!(day in head.chunks)) this.held.loadDay(day, []);
    changed.forEach((day, at) => this.held.loadDay(day, parsed(values[at], hip4SettledChunkSchema, `the rows of ${day}`)?.rows ?? []));
    if (newCounts) this.held.loadCounts(parsed(values[values.length - 1], hip4SettledDaysCopySchema, 'the counts per day')?.days ?? {});
    this.held.floor = head.floor;
    this.head = head;
    this.versions = new Map(Object.entries(head.chunks));
    this.daysVersion = head.daysVersion;
    return head;
  }

  /** The tracker's state; null when none is stored or it cannot be trusted. */
  public async readTracker(): Promise<Hip4SettledTracker | null> {
    const [raw] = await this.io.read([HIP4_SETTLED_TRACKER_KEY]);
    return parsed<Hip4SettledTracker>(raw, hip4SettledTrackerSchema, 'the tracker state');
  }

  /**
   * Writes what changed. A write that fails leaves Redis as it was and drops this process's copy, which then differs
   * from it: the next `sync` reads it again.
   */
  public async save(state: Hip4SettledState, tracker: Hip4SettledTracker): Promise<void> {
    this.held.trim(HIP4_SETTLED_ROWS_MAX);
    const changes = this.held.takeChanges();
    const savedAt = Math.max(this.now(), (this.head?.savedAt ?? 0) + 1);
    const set: Array<[string, string]> = [];
    const remove: string[] = [];
    const chunks = { ...this.head?.chunks };
    for (const day of changes.days) {
      const rows = this.held.rowsOfDay(day);
      if (rows.length === 0) {
        remove.push(HIP4_SETTLED_ROWS_KEY_PREFIX + day);
        delete chunks[day];
      } else {
        set.push([HIP4_SETTLED_ROWS_KEY_PREFIX + day, JSON.stringify({ rows })]);
        chunks[day] = savedAt;
      }
    }
    const newCounts = changes.counts || !this.head;
    if (newCounts) set.push([HIP4_SETTLED_DAYS_KEY, JSON.stringify({ days: Object.fromEntries(this.held.dayCounts()) })]);
    const head: Hip4SettledHead = {
      ...state,
      revision: (this.head?.revision ?? 0) + 1,
      savedAt,
      pending: tracker.pending.length,
      unread: tracker.unread.length,
      floor: this.held.floor,
      chunks,
      daysVersion: newCounts ? savedAt : (this.head?.daysVersion ?? savedAt),
    };
    set.push([HIP4_SETTLED_TRACKER_KEY, JSON.stringify(tracker)], [HIP4_SETTLED_HEAD_KEY, JSON.stringify(head)]);
    try {
      await this.io.write(set, remove, HIP4_SETTLED_TTL_S);
    } catch (error) {
      this.forget();
      throw error;
    }
    this.head = head;
    this.versions = new Map(Object.entries(chunks));
    this.daysVersion = head.daysVersion;
  }

  private forget(): void {
    this.held = new Hip4SettledBook();
    this.head = null;
    this.versions = new Map();
    this.daysVersion = -1;
  }
}
