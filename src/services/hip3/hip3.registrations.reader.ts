import { HIP3_REGISTRATIONS_KEY, HIP3_REGISTRATIONS_READ_MEMO_MS, HIP3_REGISTRATIONS_REDIS_TTL_S } from '../../constants/hip3';
import { registrationsCopySchema } from '../../contracts/hip3/registrations';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { SingleFlight } from '../../utils/singleFlight';
import { registrationsViewOf, type RegistrationsView } from './hip3.registrations';

/**
 * The registrations digest the loop keeps in Redis, as the routes read it (never the feed, never an upstream call),
 * read again at most every 30 seconds per process however many requests ask. A read that fails serves the view held
 * until the copy it came from would have left Redis; a copy that is not what this version writes is ignored.
 */
export class Hip3RegistrationsReader {
  private static instance: Hip3RegistrationsReader;

  private held: { view: RegistrationsView | null; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly store: (key: string) => Promise<string | null> = (key) => redisService.get(key),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): Hip3RegistrationsReader {
    if (!Hip3RegistrationsReader.instance) Hip3RegistrationsReader.instance = new Hip3RegistrationsReader();
    return Hip3RegistrationsReader.instance;
  }

  /** The view of the digest, or null when there is none (the loop has not read the feed yet, or not for a day). */
  public get(): Promise<RegistrationsView | null> {
    const held = this.held;
    const age = held ? this.now() - held.at : -1;
    if (held && age >= 0 && age < HIP3_REGISTRATIONS_READ_MEMO_MS) return Promise.resolve(held.view);
    return this.flight.run('registrations', () => this.refresh());
  }

  private async refresh(): Promise<RegistrationsView | null> {
    const now = this.now();
    let raw: string | null;
    try {
      raw = await this.store(HIP3_REGISTRATIONS_KEY);
    } catch {
      // Redis cannot be read: what is held stands while the copy it came from would still be in Redis.
      const view = this.held?.view && now - this.held.view.readAt <= HIP3_REGISTRATIONS_REDIS_TTL_S * 1000 ? this.held.view : null;
      this.held = { view, at: now };
      return view;
    }
    const view = this.parse(raw);
    this.held = { view, at: now };
    return view;
  }

  private parse(raw: string | null): RegistrationsView | null {
    if (!raw) return null;
    try {
      const parsed = registrationsCopySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return registrationsViewOf(parsed.data);
      logDeduplicator.warn('HIP-3 registrations: the copy in Redis is not what the loop writes, ignored');
    } catch {
      logDeduplicator.warn('HIP-3 registrations: the copy in Redis could not be parsed, ignored');
    }
    return null;
  }
}
