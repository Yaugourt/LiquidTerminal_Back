/**
 * Machine codes of the Spot section that say why a block is not `ok`, in the style of `HIP4_REASON`. Reasons are plain
 * strings on the wire, and only the codes a unit emits exist.
 */
export const SPOT_REASON = {
  /** The spot poller's copy is missing: it has not read Hyperliquid yet, or Redis cannot be read. */
  MARKET_NO_COPY: 'SPOT_MARKET_NO_COPY',
  /** The poller's copy is more than three minutes old: the figures are those of its last write. */
  MARKET_STALE: 'SPOT_MARKET_STALE',
  /** A pair that traded is quoted in a token with no price against USDC: it is left out of every volume. */
  PAIRS_UNPRICED: 'SPOT_PAIRS_UNPRICED',
  /** The fee series has no copy. */
  FEES_NO_COPY: 'SPOT_FEES_NO_COPY',
  /** The last reading of the fee series is more than 30 minutes old. */
  FEES_STALE: 'SPOT_FEES_STALE',
  /** The series has no reading 24 hours before its last one: no difference can be made. */
  FEES_NO_WINDOW: 'SPOT_FEES_NO_WINDOW',
  /** The daily candle loop is switched off (`SPOT_DAILY_VOLUMES_ENABLED=false`). */
  DAYS_OFF: 'SPOT_DAYS_OFF',
  /** No pair has its candles yet, or HYPE/USDC has none (its line would read 0): the first fill has just started, or Redis cannot be read. */
  DAYS_NO_COPY: 'SPOT_DAYS_NO_COPY',
  /** Some pairs have no candles up to the last day shown: the totals cover `pairsRead` of `pairsTotal` pairs. */
  DAYS_PAIRS_UNREAD: 'SPOT_DAYS_PAIRS_UNREAD',
  /** The last complete day is not there more than an hour after midnight UTC. */
  DAYS_STALE: 'SPOT_DAYS_STALE',
  /** The details of a token the block lists are not read: its age, its deployer and its cap are unknown. */
  DETAILS_UNREAD: 'SPOT_DETAILS_UNREAD',
  /** The holder list of a token the cap rule needs is not read. */
  HOLDERS_UNREAD: 'SPOT_HOLDERS_UNREAD',
  /** The holder checks are switched off (`SPOT_HOLDER_CHECKS_ENABLED=false`). */
  HOLDERS_OFF: 'SPOT_HOLDERS_OFF',
  /** Some tokens have no deployer read: the bridged figures are floors. */
  DEPLOYERS_UNREAD: 'SPOT_DEPLOYERS_UNREAD',
  /** The spot deploy state has no copy. */
  AUCTION_NO_COPY: 'SPOT_AUCTION_NO_COPY',
  /** The deploy state is more than five minutes old, or it still shows a slot that has ended. */
  AUCTION_STALE: 'SPOT_AUCTION_STALE',
  /** The list of past sales has no copy: the sales of 30 days are not counted. */
  SALES_NO_COPY: 'SPOT_SALES_NO_COPY',
  /** The order books loop is switched off (`SPOT_BOOKS_ENABLED=false`). */
  BOOKS_OFF: 'SPOT_BOOKS_OFF',
  /** No book is held that says something of the market: the loop has just started, has not passed for an hour, or Redis cannot be read. */
  BOOKS_NO_COPY: 'SPOT_BOOKS_NO_COPY',
  /** Some of the most traded pairs have no book: not read yet, or their reads failed. */
  BOOKS_UNREAD: 'SPOT_BOOKS_UNREAD',
  /** A book shown is more than 15 minutes old. */
  BOOKS_STALE: 'SPOT_BOOKS_STALE',
  /** The list of past sales was read more than ten minutes ago. */
  SALES_STALE: 'SPOT_SALES_STALE',
  /** The slot of the deploy state does not last 31 hours: the rule of the slots does not hold, no past slot is computed. */
  SLOT_RULE_CHANGED: 'SPOT_SLOT_RULE_CHANGED',
  /** No copy of the deploy actions is held. */
  DEPLOY_ACTIONS_NO_COPY: 'SPOT_DEPLOY_ACTIONS_NO_COPY',
  /** The held copy of the deploy actions was read more than an hour ago. */
  DEPLOY_ACTIONS_STALE: 'SPOT_DEPLOY_ACTIONS_STALE',
} as const;
export type SpotReason = (typeof SPOT_REASON)[keyof typeof SPOT_REASON];
