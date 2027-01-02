import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /traders/overview` answers inside the standard `{ success: true, data }` envelope: the figures of the
 * Traders Overview, one block per panel, each `{ status, readAt, source, reasons, data }` as in the Perpetuals
 * Overview (`readAt` is when the oldest input of the block was read, `data` is null exactly when the block is
 * `unavailable`). Dollars are USD numbers, shares are fractions (0.427 = 42.7 %), times are epoch milliseconds. A
 * figure that cannot be known is `null`, never 0.
 *
 * Three ways of counting people, never mixed in one figure:
 * - addresses that traded (the data indexer's rankings and 24 h count: every address with a fill in the window);
 * - accounts listed by Hyperliquid (rows of its public ranking file: a floor, not the number of traders);
 * - the positioning cohort (up to 80 addresses picked from the 24 h lists: "Top traders", never the market).
 */

const int = z.number().int();
const nullableNumber = z.number().nullable();

/** When each input was read; null when it was not. */
export const tradersAsOfSchema = z.object({
  /** When the API last downloaded Hyperliquid's ranking file. */
  fileAt: int.nullable(),
  /** When the data indexer computed its 7 d ranking (`refreshed_at`). */
  ranking7dAt: int.nullable(),
});
export type TradersAsOf = z.infer<typeof tradersAsOfSchema>;

/** A count of addresses that traded in a ranked window, with the time the data indexer computed it. */
export const rankedCountSchema = z.object({ count: int, rankedAt: int.nullable() });

/** `glance`: the ribbon. Each cell is null when its input was not read; the block's reasons say which. */
export const tradersGlanceSchema = z.object({
  /** Addresses with a fill in the last 24 h (rolling), and the change the data indexer gives (its base is not documented). */
  traded24h: z.object({ count: int, changePct: nullableNumber, readAt: int }).nullable(),
  traded7d: rankedCountSchema.nullable(),
  traded30d: rankedCountSchema.nullable(),
  /** Since the data indexer's source starts (the start is not published with the figure). */
  tradedAll: rankedCountSchema.nullable(),
  /** Rows of Hyperliquid's ranking file, and how many of them have a volume this week. */
  listed: z.object({ accounts: int, tradedWeek: int, readAt: int }).nullable(),
  /** The value now of the listed accounts: median, mean and how many are at $0. */
  listedValue: z.object({ median: z.number(), mean: z.number(), atZero: int }).nullable(),
});
export type TradersGlance = z.infer<typeof tradersGlanceSchema>;

/** `activeSeries`: one hourly sample of the 24 h count, oldest first. The last hour may still be in progress. */
export const tradersActiveSeriesSchema = z.object({
  points: z.array(z.object({ time: int, value: z.number() })),
  /** The start of the hour in progress when the answer was built: a point at this time is not a complete hour. */
  hourInProgress: int,
});
export type TradersActiveSeries = z.infer<typeof tradersActiveSeriesSchema>;

export const fileWindowSchema = z.enum(['day', 'week', 'month', 'allTime']);

/** One window of the listed accounts' results, among those with a volume in it (`traded`). */
export const winnersWindowSchema = z.object({
  window: fileWindowSchema,
  traded: int,
  inGain: int,
  inLoss: int,
  atZero: int,
  /** Sum of the gains (positive) and of the losses (negative) of the accounts that traded; `net` is their sum. */
  gains: z.number(),
  losses: z.number(),
  net: z.number(),
  /** Accounts with a result and no volume in the window: counted apart, never among the winners. */
  noVolume: z.object({ accounts: int, net: z.number() }),
});
export type WinnersWindow = z.infer<typeof winnersWindowSchema>;

export const tradersWinnersSchema = z.object({ listed: int, windows: z.array(winnersWindowSchema) });
export type TradersWinners = z.infer<typeof tradersWinnersSchema>;

/**
 * Listed accounts with no volume in any window of the file, the all-time one included, and their value. They hold most of
 * the value listed (about three quarters on 2027-01-01), so a share of the value says little of traders without them.
 */
export const neverTradedSchema = z.object({ accounts: int, value: z.number() });

export const sizeClassKeySchema = z.enum(['under1k', '1kTo10k', '10kTo100k', '100kTo1m', '1mTo10m', '10mPlus']);

/** `accountSize`: the listed accounts by their value now. */
export const tradersAccountSizeSchema = z.object({
  listed: int,
  valueListed: z.number(),
  classes: z.array(
    z.object({
      key: sizeClassKeySchema,
      min: z.number(),
      /** Exclusive; null for the last class. */
      max: nullableNumber,
      accounts: int,
      value: z.number(),
      /** Accounts of the class with a volume this week. */
      tradedWeek: int,
      /** Accounts of the class at exactly $0 (the first class only can have any). */
      atZero: int,
      neverTraded: neverTradedSchema,
    })
  ),
});
export type TradersAccountSize = z.infer<typeof tradersAccountSizeSchema>;

/** The share held by the N largest of a measure; null when N is not smaller than the population (it would be 100 %). */
export const concentrationRowSchema = z.object({
  top: int,
  volumeShare: nullableNumber,
  gainsShare: nullableNumber,
  lossesShare: nullableNumber,
});

/** `concentration`: over the listed accounts that traded this week. */
export const tradersConcentrationSchema = z.object({
  window: fileWindowSchema,
  traded: int,
  inGain: int,
  gains: z.number(),
  rows: z.array(concentrationRowSchema),
});
export type TradersConcentration = z.infer<typeof tradersConcentrationSchema>;

/** The mark of an address from the data only: in our vault list (null when the list is not read), and the name its holder chose in the ranking file. */
export const addressMarksSchema = z.object({
  vault: z.boolean().nullable(),
  /** Shown beside the address, never instead of it; only a name that has the form of one. Its source is Hyperliquid's ranking file. */
  name: z.string().nullable(),
});

/** `top5`: the first rows of the data indexer's 7 d ranking by net result. A door to the Leaderboard, not a hall of fame. */
export const tradersTop5Schema = z.object({
  rankedAt: int.nullable(),
  rows: z.array(
    addressMarksSchema.extend({
      rank: int,
      address: z.string(),
      /** Realized result minus fees over the window. */
      net: z.number(),
      volume: z.number(),
      /** Executions (fills) in the window. */
      fills: int,
      /** Closed round trips in the window (the source's `trade_count`): not a count of trades. */
      roundTrips: int,
      realized: z.number(),
      /** Fees paid; negative is a rebate. */
      fees: z.number(),
    })
  ),
});
export type TradersTop5 = z.infer<typeof tradersTop5Schema>;

/** `liquidated`: our liquidation table over the last 24 h. An event is one address liquidated in one transaction, with an amount. */
export const tradersLiquidatedSchema = z.object({
  hours: int,
  events: int,
  longs: int,
  shorts: int,
  notional: z.number(),
  largest: z.number(),
  wallets: int,
  /** Wallets with more than one event in the window. */
  walletsRepeat: int,
  /**
   * Hours of the window for which the table holds no liquidation. Hyperliquid liquidates wallets every few minutes, so an
   * empty hour is one we did not record: above 0, the counts are a floor. Null when it was not counted.
   */
  emptyHours: int.nullable(),
});
export type TradersLiquidated = z.infer<typeof tradersLiquidatedSchema>;

/** `positions`: the largest open positions among the cohort wallets whose state the positioning loop read. */
export const tradersPositionsSchema = z.object({
  /** Wallets the loop picked, and those it could read. */
  cohortSize: int,
  addressesRead: int,
  /** Open positions of the wallets read. */
  positionsOpen: int,
  rows: z.array(
    addressMarksSchema.extend({
      address: z.string(),
      coin: z.string(),
      side: z.enum(['long', 'short']),
      /** Absolute value of the position, in dollars. */
      value: z.number(),
    })
  ),
});
export type TradersPositions = z.infer<typeof tradersPositionsSchema>;

export const tradersOverviewSchema = z.object({
  asOf: tradersAsOfSchema,
  glance: blockSchema(tradersGlanceSchema),
  activeSeries: blockSchema(tradersActiveSeriesSchema),
  winners: blockSchema(tradersWinnersSchema),
  accountSize: blockSchema(tradersAccountSizeSchema),
  concentration: blockSchema(tradersConcentrationSchema),
  top5: blockSchema(tradersTop5Schema),
  liquidated: blockSchema(tradersLiquidatedSchema),
  positions: blockSchema(tradersPositionsSchema),
});
export type TradersOverview = z.infer<typeof tradersOverviewSchema>;
