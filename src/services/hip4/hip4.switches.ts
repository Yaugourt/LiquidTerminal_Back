import { enabledUnlessFalseEnv } from '../../utils/env';

/** The HIP-4 section, its router and its routes. On unless `HIP4_ENABLED=false`. Later units hang their own spends on their own switches. */
export const hip4Enabled = (): boolean => enabledUnlessFalseEnv('HIP4_ENABLED');

/**
 * The market list loop (Hyperliquid's `outcomeMeta` once a minute and `outcomeTemplates` once an hour, 20 weight
 * each). On unless `HIP4_MARKETS_ENABLED=false`: off, the loop does not start, no read is made for it, every block
 * of the section that needs the list answers `unavailable` with `HIP4_MARKETS_NO_COPY`, and the routes that read the
 * outcome ids keep reading Hyperliquid themselves, as before the section.
 */
export const hip4MarketsEnabled = (): boolean => enabledUnlessFalseEnv('HIP4_MARKETS_ENABLED');
