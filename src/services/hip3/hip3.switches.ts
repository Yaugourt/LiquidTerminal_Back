import { enabledUnlessFalseEnv } from '../../utils/env';

/** The HIP-3 section, its router and its routes. On unless `HIP3_ENABLED=false`. Later units hang their own spends on their own switches. */
export const hip3Enabled = (): boolean => enabledUnlessFalseEnv('HIP3_ENABLED');

/**
 * The deploy auction's history read (the data indexer's `/hip3/auctions/history`, a paid read). On unless
 * `HIP3_AUCTION_HISTORY_ENABLED=false`: off, nothing is asked of the data indexer, the past-auctions block answers
 * `unavailable` and the current auction (Hyperliquid's own read) is not affected.
 */
export const hip3AuctionHistoryEnabled = (): boolean => enabledUnlessFalseEnv('HIP3_AUCTION_HISTORY_ENABLED');
