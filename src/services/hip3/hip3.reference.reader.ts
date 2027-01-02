import {
  HIP3_REFERENCE_READ_MEMO_MS,
  HIP3_REGISTRY_KEY,
  HIP3_REGISTRY_REDIS_TTL_S,
} from '../../constants/hip3';
import { PERPS_CAPS_KEY, PERPS_CAPS_REDIS_TTL_S, PERPS_LIMITS_KEY, PERPS_LIMITS_REDIS_TTL_S } from '../../constants/perps.cache';
import { registryCopySchema, type Hip3Reference, type RegistryCopy } from '../../contracts/hip3/registry';
import { capsCopySchema, limitsCopySchema, type CapsCopy, type LimitsCopy } from '../../contracts/perps/reference';
import { redisService } from '../../core/redis.service';
import { PerpsReferenceService } from '../perps/perps.reference.service';
import { Hip3CopyReader } from './hip3.copy.reader';
import { buildHip3Reference } from './hip3.reference';

type Store = (key: string) => Promise<string | null>;
const redisStore: Store = (key) => redisService.get(key);

/**
 * The caps copy the Perpetuals loop keeps (`perps:caps:v1`) as the HIP-3 section reads it: with the roles and funding
 * fields, which the Perpetuals reader's view drops. Read again at most every 30 seconds per process. The registry
 * loop asks it for the DEX and the deployers to read.
 */
export class Hip3CapsReader extends Hip3CopyReader<CapsCopy> {
  private static instance: Hip3CapsReader;

  constructor(store: Store = redisStore, now: () => number = Date.now) {
    super(
      {
        name: 'caps',
        key: PERPS_CAPS_KEY,
        memoMs: HIP3_REFERENCE_READ_MEMO_MS,
        redisTtlS: PERPS_CAPS_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = capsCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.capsReadAt,
      },
      store,
      now
    );
  }

  public static getInstance(): Hip3CapsReader {
    if (!Hip3CapsReader.instance) Hip3CapsReader.instance = new Hip3CapsReader();
    return Hip3CapsReader.instance;
  }
}

/** The DEX ceilings copy (`perps:limits:v1`, kept unless `PERPS_OI_LIMITS_ENABLED=false`) with its size cap per DEX. */
export class Hip3LimitsReader extends Hip3CopyReader<LimitsCopy> {
  private static instance: Hip3LimitsReader;

  constructor(store: Store = redisStore, now: () => number = Date.now) {
    super(
      {
        name: 'limits',
        key: PERPS_LIMITS_KEY,
        memoMs: HIP3_REFERENCE_READ_MEMO_MS,
        redisTtlS: PERPS_LIMITS_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = limitsCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.limitsReadAt,
      },
      store,
      now
    );
  }

  public static getInstance(): Hip3LimitsReader {
    if (!Hip3LimitsReader.instance) Hip3LimitsReader.instance = new Hip3LimitsReader();
    return Hip3LimitsReader.instance;
  }
}

/** The registry copy (`hip3:registry:v1`): the net deposit of each DEX and the stake of each deployer. */
export class Hip3RegistryReader extends Hip3CopyReader<RegistryCopy> {
  private static instance: Hip3RegistryReader;

  constructor(store: Store = redisStore, now: () => number = Date.now) {
    super(
      {
        name: 'registry',
        key: HIP3_REGISTRY_KEY,
        memoMs: HIP3_REFERENCE_READ_MEMO_MS,
        redisTtlS: HIP3_REGISTRY_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = registryCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
      },
      store,
      now
    );
  }

  public static getInstance(): Hip3RegistryReader {
    if (!Hip3RegistryReader.instance) Hip3RegistryReader.instance = new Hip3RegistryReader();
    return Hip3RegistryReader.instance;
  }
}

/** What the reference reader leans on. Every one has a default; the tests give fakes. */
export interface Hip3ReferenceReaderDeps {
  caps: Pick<Hip3CapsReader, 'get'>;
  limits: Pick<Hip3LimitsReader, 'get'>;
  registry: Pick<Hip3RegistryReader, 'get'>;
  /** Whether the DEX ceilings are being read at all (on unless `PERPS_OI_LIMITS_ENABLED=false`): switched off, a missing copy is "off", not "not read yet". */
  limitsEnabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip3ReferenceReaderDeps => ({
  caps: Hip3CapsReader.getInstance(),
  limits: Hip3LimitsReader.getInstance(),
  registry: Hip3RegistryReader.getInstance(),
  limitsEnabled: PerpsReferenceService.limitsEnabled,
  now: Date.now,
});

/**
 * What the routes of the DEXs tab and of the DEX page read for the registry: the registry copy (net deposit, stake),
 * the caps copy with its roles and funding fields, and the ceilings copy with its size cap, as three blocks each with
 * its own status, read time and reasons. Never an upstream call: the three copies are kept by loops, read from Redis at
 * most every 30 seconds per process, and a Redis that cannot be read serves what is held until the copy would have
 * left it (`Hip3CopyReader`). A piece with no copy is `unavailable`, an old one `stale`, one whose entries are missing
 * or old `partial` with the reason, so the route never has to guess.
 */
export class Hip3ReferenceReader {
  private static instance: Hip3ReferenceReader;

  constructor(private readonly deps: Hip3ReferenceReaderDeps = defaultDeps()) {}

  public static getInstance(): Hip3ReferenceReader {
    if (!Hip3ReferenceReader.instance) Hip3ReferenceReader.instance = new Hip3ReferenceReader();
    return Hip3ReferenceReader.instance;
  }

  /** The three pieces as they stand now. */
  public async get(): Promise<Hip3Reference> {
    const [caps, limits, registry] = await Promise.all([this.deps.caps.get(), this.deps.limits.get(), this.deps.registry.get()]);
    return buildHip3Reference({ caps, limits, registry, limitsEnabled: this.deps.limitsEnabled(), now: this.deps.now() });
  }
}
