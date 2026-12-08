/**
 * Machine codes of the HIP-3 section that say why a block is not `ok`, in the same style as `PERPS_REASON`
 * (`src/contracts/perps/status.ts`), whose codes the section also uses where the cause is the same (the market
 * snapshot, the caps copy). Reasons are plain strings on the wire: a later unit adds codes without breaking a reader.
 */
export const HIP3_REASON = {
  /** The shared `allPerpMetas` copy is not in memory (the HIP-3 universe loop has not read it, or it left memory after 30 minutes): collateral, growth mode and fee scale are null. */
  METAS_NO_COPY: 'HIP3_METAS_NO_COPY',
  /** The `allPerpMetas` copy was read more than 15 minutes ago. */
  METAS_STALE: 'HIP3_METAS_STALE',
  /** The name of a DEX's collateral token is not in the spot token table (not read yet, or a token it does not list): the symbol is null, the token index is given. */
  COLLATERAL_NAME_UNKNOWN: 'HIP3_COLLATERAL_NAME_UNKNOWN',
  /** The data indexer's per-market rows (fees, trades) are not in the HIP-3 universe copy (no tour read, or the last one is over 10 minutes old): fees and trades are null, not 0. */
  FEES_NOT_READ: 'HIP3_FEES_NOT_READ',
  /** The data indexer's last tour (its rows give the fees and trades) was read more than three tours ago. */
  FEES_STALE: 'HIP3_FEES_STALE',
  /** Some live markets have no provider row: the fee figures cover the others (`fees.markets` says how many). */
  FEES_PERIMETER_PARTIAL: 'HIP3_FEES_PERIMETER_PARTIAL',
  /** The per-DEX history (daily volume and open interest) is not built yet: it comes from our hourly table, in a later unit. */
  HISTORY_NOT_BUILT: 'HIP3_HISTORY_NOT_BUILT',
  /** The deploy auction is not read yet: its loop is a later unit. */
  AUCTION_NOT_BUILT: 'HIP3_AUCTION_NOT_BUILT',
  /** The registrations digest is not built yet: its loop is a later unit. */
  REGISTRATIONS_NOT_BUILT: 'HIP3_REGISTRATIONS_NOT_BUILT',
  /** The registrations digest has no copy: the loop has not read the feed yet, or has failed for a day. */
  REGISTRATIONS_NO_COPY: 'HIP3_REGISTRATIONS_NO_COPY',
  /** The registrations digest was read more than 15 minutes ago (the feed could not be read since). */
  REGISTRATIONS_STALE: 'HIP3_REGISTRATIONS_STALE',
  /** Some rows of the feed are in a shape this version cannot read: they are counted in `unreadRows`, not shown, not guessed. */
  REGISTRATIONS_ROWS_UNREAD: 'HIP3_REGISTRATIONS_ROWS_UNREAD',
  /** The feed holds more registrations than the digest keeps: the oldest were dropped, counts over `all` are lower bounds. */
  REGISTRATIONS_TRUNCATED: 'HIP3_REGISTRATIONS_TRUNCATED',
  /** A failed attempt carries an error text no pattern knows: its cause is `other`, the text is returned as the feed gave it. */
  REGISTRATIONS_CAUSE_UNKNOWN: 'HIP3_REGISTRATIONS_CAUSE_UNKNOWN',
} as const;
export type Hip3Reason = (typeof HIP3_REASON)[keyof typeof HIP3_REASON];
