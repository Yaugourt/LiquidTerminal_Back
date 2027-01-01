/**
 * Machine codes of the Priority fees section that say why a block is not `ok`, in the style of `HIP4_REASON`. Reasons
 * are plain strings on the wire: a later unit adds codes without breaking a reader.
 */
export const PRIORITY_FEES_REASON = {
  /** The 24 hour window (its rollups and its hourly slices) could not be read and no earlier copy is kept. */
  WINDOW_24H_NO_DATA: 'PF_WINDOW_24H_NO_DATA',
  /** The 7 day rollup could not be read and no earlier copy is kept. */
  WINDOW_7D_NO_DATA: 'PF_WINDOW_7D_NO_DATA',
  /** The fills of the whole venue (the denominators) could not be read: the shares of fills and of traders are null. */
  DENOMINATORS_NO_DATA: 'PF_DENOMINATORS_NO_DATA',
  /** The HYPE price of the read is missing: no dollar estimate is given. */
  PRICE_NO_DATA: 'PF_PRICE_NO_DATA',
  /** Some hourly slices were not answered: their neighbour covers them (it is wider), nothing is interpolated. */
  SLICES_MISSING: 'PF_SLICES_MISSING',
  /** The daily series could not be read and no earlier copy is kept. */
  DAILY_NO_DATA: 'PF_DAILY_NO_DATA',
  /** The daily candles (HYPE close, BTC range) could not be read: days carry no dollar estimate and no BTC range. */
  CANDLES_NO_DATA: 'PF_CANDLES_NO_DATA',
  /** The ranking of payers could not be read and no earlier copy is kept. */
  PAYERS_NO_DATA: 'PF_PAYERS_NO_DATA',
  /** The ranking of payers is switched off (`PRIORITY_FEES_LEADERBOARD_ENABLED`): it is not read, and no earlier copy is given. */
  PAYERS_OFF: 'PF_PAYERS_OFF',
  /** The last fills that paid a priority fee could not be read and no earlier copy is kept. */
  FILLS_NO_DATA: 'PF_FILLS_NO_DATA',
  /** The live state of the gossip auctions could not be read and no earlier copy is kept. */
  GOSSIP_LIVE_NO_DATA: 'PF_GOSSIP_LIVE_NO_DATA',
  /** The stored readings of the gossip auctions could not be read and no earlier copy is kept. */
  GOSSIP_HISTORY_NO_DATA: 'PF_GOSSIP_HISTORY_NO_DATA',
  /** The copy of the stored gossip readings covers less than the 24 hours asked (it is still filling, or a read stopped early). */
  GOSSIP_HISTORY_SHORT: 'PF_GOSSIP_HISTORY_SHORT',
  /** A read failed and the figures are those of the last copy kept, older than its cadence allows. */
  COPY_STALE: 'PF_COPY_STALE',
} as const;
export type PriorityFeesReason = (typeof PRIORITY_FEES_REASON)[keyof typeof PRIORITY_FEES_REASON];
