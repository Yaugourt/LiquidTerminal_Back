import answers from './dex-limits-2026-12-06.json';
import relayIo from './dex-limits-relay-io-2026-12-08.json';
import relayXyz from './dex-limits-relay-xyz-2026-12-08.json';
import { PERPS_LIMITS_KEY } from '../../../src/constants/perps.cache';
import type { LimitsCopy } from '../../../src/contracts/perps/reference';
import { limitsViewOf, mergeLimitsPass, parseDexLimits } from '../../../src/services/perps/perps.reference';

/**
 * The ceilings of the ten HIP-3 DEXes as Hyperliquid answered `perpDexLimits` on 2026-12-06 (the real answers, see
 * `dex-limits-2026-12-06.json`), parsed and kept the way the limits loop keeps them. The snapshot fixtures of
 * 2026-11-21 have four active DEXes (xyz, para, io, mkts): the other six are in the copy and must not be on the page.
 */
/** The data provider's relay's own answers to `perpDexLimits`, measured 2026-12-08 (3 credits each): the same four keys as Hyperliquid's. */
export const RELAY_LIMITS: Record<string, unknown> = { xyz: relayXyz, io: relayIo };

export const RECORDED_LIMITS = answers.answers as Record<string, unknown>;

export function limitsCopy(readAt: number, previous: LimitsCopy | null = null): LimitsCopy {
  // The loop wants the DEXes that have caps: `abcd` has none, so it is not asked and not in the copy.
  const read = Object.fromEntries(
    Object.entries(RECORDED_LIMITS)
      .filter(([, raw]) => (raw as { coinToOiCap: unknown[] }).coinToOiCap.length > 0)
      .map(([dex, raw]) => [dex, parseDexLimits(raw)])
  );
  return mergeLimitsPass(previous, { at: readAt, wanted: Object.keys(read), read, sources: ['hypedexer'] });
}

export const limitsView = (readAt: number) => limitsViewOf(limitsCopy(readAt));

/** The Redis entry the route tests serve the limits copy from. */
export const limitsStoreEntry = (readAt: number): [string, string] => [PERPS_LIMITS_KEY, JSON.stringify(limitsCopy(readAt))];
