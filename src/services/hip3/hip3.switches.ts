import { enabledUnlessFalseEnv } from '../../utils/env';

/** The HIP-3 section, its router and its routes. On unless `HIP3_ENABLED=false`. Later units hang their own spends on their own switches. */
export const hip3Enabled = (): boolean => enabledUnlessFalseEnv('HIP3_ENABLED');

/**
 * The deploy auction's history read (the data indexer's `/hip3/auctions/history`, a paid read). On unless
 * `HIP3_AUCTION_HISTORY_ENABLED=false`: off, nothing is asked of the data indexer, the past-auctions block answers
 * `unavailable` and the current auction (Hyperliquid's own read) is not affected.
 */
export const hip3AuctionHistoryEnabled = (): boolean => enabledUnlessFalseEnv('HIP3_AUCTION_HISTORY_ENABLED');

/**
 * The history of the section and of each DEX (`GET /hip3/history`, `GET /hip3/dexs/:dex/history`, the Overview's
 * `history` block and sparklines): four scheduler views over our own hourly table, no upstream call. On unless
 * `HIP3_HISTORY_ENABLED=false`: off, no view is asked for (nothing reads the table for it), the two routes answer 503
 * `HIP3_HISTORY_DISABLED` and the Overview's block says `HIP3_HISTORY_OFF`.
 */
export const hip3HistoryEnabled = (): boolean => enabledUnlessFalseEnv('HIP3_HISTORY_ENABLED');

/**
 * The top traders of a DEX (`GET /hip3/dexs/:dex/traders`): one view of the scheduler per DEX, each reading the data
 * indexer's per-DEX ranking (a paid read, 3 credits) once an hour while the DEX's page is open and never otherwise.
 * On unless `HIP3_TRADERS_ENABLED=false`: off, no view is asked for and nothing is read from the data indexer, and the
 * route answers 200 with the block `unavailable` (`HIP3_TRADERS_OFF`).
 */
export const hip3TradersEnabled = (): boolean => enabledUnlessFalseEnv('HIP3_TRADERS_ENABLED');

/**
 * The events journal (`GET /hip3/events`, the halt date of the Overview and of the DEX page): a tracker that compares
 * copies we already hold once a minute and writes about ten rows a day to our own database. No upstream call. On unless
 * `HIP3_EVENTS_ENABLED=false`: off, the tracker does not start, no view is asked for, the route answers 503
 * `HIP3_EVENTS_DISABLED` and a halted DEX has no date (`HIP3_EVENTS_OFF`).
 */
export const hip3EventsEnabled = (): boolean => enabledUnlessFalseEnv('HIP3_EVENTS_ENABLED');

/**
 * The share of stock volume traded while New York is closed (`GET /hip3/off-hours`): candle reads on Hyperliquid. Off by
 * default: only the exact word `true` turns it on, with the section.
 */
export const hip3OffHoursEnabled = (): boolean => hip3Enabled() && process.env.HIP3_OFF_HOURS_ENABLED === 'true';

/** A new market's volume after listing (`GET /hip3/new-market-volume`): candle reads. Off by default, as above. */
export const hip3NewMarketVolumeEnabled = (): boolean => hip3Enabled() && process.env.HIP3_NEW_MARKET_VOLUME_ENABLED === 'true';
