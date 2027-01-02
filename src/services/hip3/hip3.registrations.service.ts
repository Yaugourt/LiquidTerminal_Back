import {
  HIP3_REGISTRATIONS_EVERY_MS,
  HIP3_REGISTRATIONS_KEY,
  HIP3_REGISTRATIONS_LOCK,
  HIP3_REGISTRATIONS_REDIS_TTL_S,
} from '../../constants/hip3';
import { registrationsCopySchema, type RegistrationsCopy } from '../../contracts/hip3/registrations';
import { HypurrscanFeedsService } from '../hypurrscan/hypurrscanFeeds.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { ReferenceLoop, REFERENCE_TICK_MS, type ReferenceLoopConfig, type ReferenceLoopDeps } from '../perps/perps.reference.service';
import { buildRegistrationsCopy } from './hip3.registrations';
import { hip3Enabled } from './hip3.switches';

/** The feed as the loop reads it: the data, and whether it is an old copy standing in for a fetch that failed. */
export interface RegistrationsFeedRead {
  data: unknown;
  stale: boolean;
}

/**
 * One pass of the loop: the perp deploy feed through its shared service (own breaker, 8 s cut, one fetch a minute
 * at most whatever the readers), turned into the digest. A feed served from an old copy is a failed read: the digest
 * keeps its previous copy and its own read time instead of stamping old data with the current time.
 */
export function registrationsReader(
  feed: () => Promise<RegistrationsFeedRead> = () => HypurrscanFeedsService.getInstance().getPastAuctionsPerpFresh()
): ReferenceLoopConfig<RegistrationsCopy>['read'] {
  return async (_previous, now) => {
    const read = await feed();
    if (read.stale) throw new Error('the registrations feed could not be fetched, an older copy was given');
    const copy = buildRegistrationsCopy(read.data, now);
    if (copy.unreadRows > 0) {
      logDeduplicator.warn('HIP-3 registrations: rows of the feed are in a shape this version cannot read', { unreadRows: copy.unreadRows, feedRows: copy.feedRows });
    }
    return copy;
  };
}

/**
 * The registrations loop (H-R4): every 5 minutes the perp deploy feed is read and kept as a slim digest in Redis
 * (`hip3:registrations:v1`, one writer across instances). The routes read the digest through
 * `Hip3RegistrationsReader`, never the feed. It is the `ReferenceLoop` of the Perpetuals reference data, unchanged:
 * a failed pass keeps the last copy and is tried again after two minutes. Started by the client initializer, and
 * only while `HIP3_ENABLED` is not `false`: off, no tick, no Redis read and no call.
 */
export class Hip3RegistrationsService {
  private static instance: Hip3RegistrationsService;

  private readonly loop: ReferenceLoop<RegistrationsCopy>;

  constructor(read: ReferenceLoopConfig<RegistrationsCopy>['read'] = registrationsReader(), deps?: ReferenceLoopDeps) {
    this.loop = new ReferenceLoop<RegistrationsCopy>(
      {
        name: 'hip3 registrations',
        redisKey: HIP3_REGISTRATIONS_KEY,
        lockKey: HIP3_REGISTRATIONS_LOCK,
        everyMs: HIP3_REGISTRATIONS_EVERY_MS,
        redisTtlS: HIP3_REGISTRATIONS_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = registrationsCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
        read,
      },
      deps
    );
  }

  public static getInstance(): Hip3RegistrationsService {
    if (!Hip3RegistrationsService.instance) Hip3RegistrationsService.instance = new Hip3RegistrationsService();
    return Hip3RegistrationsService.instance;
  }

  public startPolling(): void {
    if (!hip3Enabled()) {
      logDeduplicator.info('HIP-3 registrations read disabled (HIP3_ENABLED=false)');
      return;
    }
    this.loop.start();
    logDeduplicator.info('HIP-3 registrations read started', { everyS: HIP3_REGISTRATIONS_EVERY_MS / 1000, tickS: REFERENCE_TICK_MS / 1000 });
  }

  public stopPolling(): void {
    this.loop.stop();
  }

  /** The look the timer takes every minute at whether a pass is due: public for the tests, never throws. */
  public tick(): Promise<void> {
    return this.loop.tick();
  }
}
