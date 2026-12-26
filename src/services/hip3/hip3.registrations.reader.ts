import { HIP3_REGISTRATIONS_KEY, HIP3_REGISTRATIONS_READ_MEMO_MS, HIP3_REGISTRATIONS_REDIS_TTL_S } from '../../constants/hip3';
import { registrationsCopySchema } from '../../contracts/hip3/registrations';
import { redisService } from '../../core/redis.service';
import { Hip3CopyReader } from './hip3.copy.reader';
import { registrationsViewOf, type RegistrationsView } from './hip3.registrations';

/**
 * The registrations digest the loop keeps in Redis, as the routes read it (never the feed, never an upstream call),
 * read again at most every 30 seconds per process however many requests ask (`Hip3CopyReader`).
 */
export class Hip3RegistrationsReader extends Hip3CopyReader<RegistrationsView> {
  private static instance: Hip3RegistrationsReader;

  constructor(store: (key: string) => Promise<string | null> = (key) => redisService.get(key), now: () => number = Date.now) {
    super(
      {
        name: 'registrations',
        key: HIP3_REGISTRATIONS_KEY,
        memoMs: HIP3_REGISTRATIONS_READ_MEMO_MS,
        redisTtlS: HIP3_REGISTRATIONS_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = registrationsCopySchema.safeParse(raw);
          return parsed.success ? registrationsViewOf(parsed.data) : null;
        },
        readAtOf: (view) => view.readAt,
      },
      store,
      now
    );
  }

  public static getInstance(): Hip3RegistrationsReader {
    if (!Hip3RegistrationsReader.instance) Hip3RegistrationsReader.instance = new Hip3RegistrationsReader();
    return Hip3RegistrationsReader.instance;
  }
}
