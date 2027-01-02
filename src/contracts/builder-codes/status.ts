/**
 * Machine codes of the Builder codes section that say why a block is not `ok` or why a figure is null, in the style
 * of `HIP4_REASON`. Reasons are plain strings on the wire: the front maps them to words.
 */
export const BUILDER_CODES_REASON = {
  /** The totals of the four windows could not be read and no copy is kept. */
  STATS_NOT_READ: 'BUILDER_CODES_STATS_NOT_READ',
  /** The totals are served from a copy older than three minutes (the last read failed). */
  STATS_STALE: 'BUILDER_CODES_STATS_STALE',
  /** A ranking could not be read and no copy is kept. */
  RANKING_NOT_READ: 'BUILDER_CODES_RANKING_NOT_READ',
  /** A ranking is served from a copy older than three minutes. */
  RANKING_STALE: 'BUILDER_CODES_RANKING_STALE',
  /** A ranking and the total it is compared with were not read within the same minute: the share is not given. */
  READS_APART: 'BUILDER_CODES_READS_APART',
  /**
   * The share of Hyperliquid's volume that goes through builders is not given: the builders' volume counts every
   * fill that carries a code, buys and sells, and the side and perimeter of Hyperliquid's own volume figure are not
   * confirmed by the data source yet.
   */
  VOLUME_PERIMETER_UNCONFIRMED: 'BUILDER_CODES_VOLUME_PERIMETER_UNCONFIRMED',
  /** The change over 7 days is not given: the previous week the data source returns is not verified. */
  PREVIOUS_WEEK_UNVERIFIED: 'BUILDER_CODES_PREVIOUS_WEEK_UNVERIFIED',
  /** A figure per day has no meaning for a window shorter than a day. */
  WINDOW_UNDER_A_DAY: 'BUILDER_CODES_WINDOW_UNDER_A_DAY',
  /** The data source gives no change for this figure (the previous period was zero). */
  NO_PREVIOUS_PERIOD: 'BUILDER_CODES_NO_PREVIOUS_PERIOD',
  /** Unique users are counted per builder: a user of two builders is in both, so they are never added up. */
  USERS_NOT_ADDITIVE: 'BUILDER_CODES_USERS_NOT_ADDITIVE',
  /** The total a share is taken of is zero. */
  ZERO_TOTAL: 'BUILDER_CODES_ZERO_TOTAL',
  /** The daily table could not be read and no copy is kept. */
  HISTORY_NOT_READ: 'BUILDER_CODES_HISTORY_NOT_READ',
  /** The daily table is served from a copy older than three minutes (the last read failed). */
  HISTORY_STALE: 'BUILDER_CODES_HISTORY_STALE',
  /** The daily table holds no day yet. */
  HISTORY_EMPTY: 'BUILDER_CODES_HISTORY_EMPTY',
  /** The daily files of this builder are not read: only the builders that lead now, or once did, are followed. */
  NOT_TRACKED: 'BUILDER_CODES_NOT_TRACKED',
  /** The daily files of this builder are being read again from the past: its last weeks are not known yet. */
  HISTORY_BEHIND: 'BUILDER_CODES_HISTORY_BEHIND',
  /** A week with a day missing has no figure. */
  WEEK_PARTIAL: 'BUILDER_CODES_WEEK_PARTIAL',
  /** The week is in progress (its Sunday has not closed) and its days so far were read: its figures come later. */
  WEEK_RUNNING: 'BUILDER_CODES_WEEK_RUNNING',
  /** The week is over and the files of its last days are not in yet: its figures come with them. */
  WEEK_LATE: 'BUILDER_CODES_WEEK_LATE',
  /** Its seven days were read, but not for every builder followed: its sums would be too low. */
  WEEK_BUILDERS_MISSING: 'BUILDER_CODES_WEEK_BUILDERS_MISSING',
  /** The change needs the week before to be complete too. */
  PREVIOUS_WEEK_PARTIAL: 'BUILDER_CODES_PREVIOUS_WEEK_PARTIAL',
} as const;
export type BuilderCodesReason = (typeof BUILDER_CODES_REASON)[keyof typeof BUILDER_CODES_REASON];
