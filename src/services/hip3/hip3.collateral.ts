import { HIP3_COLLATERAL_MEMO_MS, HIP3_COLLATERAL_RETRY_MS, HIP3_SPOT_RAW_KEY } from '../../constants/hip3';
import { RETIRED_STABLECOIN_INDEX } from '../../constants/retired-stablecoin';
import { redisService } from '../../core/redis.service';
import { SingleFlight } from '../../utils/singleFlight';
import { logDeduplicator } from '../../utils/logDeduplicator';

/**
 * Names of the spot tokens, by token index: a HIP-3 DEX's collateral is a spot token (`allPerpMetas` gives its
 * index only). Read from the spot poller's copy of `spotMeta` in Redis, never from Hyperliquid.
 */
export interface SpotTokenNames {
  names: ReadonlyMap<number, string>;
  /** When the table was read from Redis, epoch ms (the spot poller rewrites it every few seconds; tokens are only ever added). */
  readAt: number;
}

/** The token names of the spot poller's copy `[spotMeta, contexts]`, the retired stablecoin left out; null when it is not that shape or lists no token. */
export function spotTokenNames(raw: unknown): Map<number, string> | null {
  const meta: unknown = Array.isArray(raw) ? raw[0] : null;
  const tokens: unknown = typeof meta === 'object' && meta !== null ? (meta as { tokens?: unknown }).tokens : null;
  if (!Array.isArray(tokens)) return null;
  const names = new Map<number, string>();
  for (const token of tokens) {
    if (typeof token !== 'object' || token === null) continue;
    const { index, name } = token as { index?: unknown; name?: unknown };
    if (typeof index === 'number' && Number.isInteger(index) && index !== RETIRED_STABLECOIN_INDEX && typeof name === 'string' && name !== '') names.set(index, name);
  }
  return names.size > 0 ? names : null;
}

/**
 * The spot token table, read from Redis at most once every 10 minutes (one GET) and kept in memory. A failed read
 * is tried again after a minute and the last table is served meanwhile: names do not change, so an old table is
 * still right.
 */
export class Hip3CollateralNames {
  private static instance: Hip3CollateralNames;

  private held: SpotTokenNames | null = null;
  /** When the last read was tried; null before the first, which is always due. */
  private checkedAt: number | null = null;
  private lastOk = true;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly store: (key: string) => Promise<string | null> = (key) => redisService.get(key),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): Hip3CollateralNames {
    if (!Hip3CollateralNames.instance) Hip3CollateralNames.instance = new Hip3CollateralNames();
    return Hip3CollateralNames.instance;
  }

  /** The table, or null while none has ever been read. Callers asking together share one read. */
  public get(): Promise<SpotTokenNames | null> {
    return this.flight.run('names', async () => {
      const age = this.checkedAt === null ? -1 : this.now() - this.checkedAt;
      const wait = this.lastOk && this.held ? HIP3_COLLATERAL_MEMO_MS : HIP3_COLLATERAL_RETRY_MS;
      return age >= 0 && age < wait ? this.held : this.refresh();
    });
  }

  private async refresh(): Promise<SpotTokenNames | null> {
    this.checkedAt = this.now();
    try {
      const raw = await this.store(HIP3_SPOT_RAW_KEY);
      const names = raw ? spotTokenNames(JSON.parse(raw)) : null;
      this.lastOk = names !== null;
      if (names) this.held = { names, readAt: this.checkedAt };
    } catch (error) {
      this.lastOk = false;
      logDeduplicator.warn('HIP-3: the spot token names could not be read, the last table is kept', { error: error instanceof Error ? error.message : String(error) });
    }
    return this.held;
  }
}
