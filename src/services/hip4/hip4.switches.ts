import { enabledUnlessFalseEnv } from '../../utils/env';

/** The HIP-4 section, its router and its routes. On unless `HIP4_ENABLED=false`. Later units hang their own spends on their own switches. */
export const hip4Enabled = (): boolean => enabledUnlessFalseEnv('HIP4_ENABLED');

/**
 * The market list loop (Hyperliquid's `outcomeMeta` once a minute and `outcomeTemplates` once an hour, 20 weight
 * each). On unless `HIP4_ENABLED=false` or `HIP4_MARKETS_ENABLED=false`. Off, the loop does not start and no read is made
 * for it: the copy in Redis is no longer renewed (the blocks serve it until it leaves Redis, `stale` meanwhile, then
 * say `HIP4_MARKETS_NO_COPY`), and the routes that read the outcome ids or the registry keep reading Hyperliquid
 * themselves, as before the section.
 */
export const hip4MarketsEnabled = (): boolean => hip4Enabled() && enabledUnlessFalseEnv('HIP4_MARKETS_ENABLED');
