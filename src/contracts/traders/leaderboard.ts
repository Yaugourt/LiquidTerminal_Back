import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { addressMarksSchema, fileWindowSchema } from './overview';

/**
 * What `GET /traders/leaderboard` answers inside `{ success: true, data }`. Two sources, never mixed in one rank:
 * - `listed`: Hyperliquid's ranking file (the accounts it lists, with their value and their result per window);
 * - `ranked`: the data indexer's ranking of every address that traded (7 d, 30 d, all time; by result or volume).
 * An address has one account value on the page: the file's, with the time the file was read. Dollars are USD, ROI and
 * shares are fractions, times are epoch milliseconds, a figure that is not known is `null` with its reason.
 */

export const LEADERBOARD_SOURCES = ['listed', 'ranked'] as const;
export const LEADERBOARD_SORTS = ['gains', 'losses', 'volume', 'value', 'roi'] as const;

export const leaderboardRequestSchema = z.object({
  source: z.enum(LEADERBOARD_SOURCES),
  window: fileWindowSchema,
  sort: z.enum(LEADERBOARD_SORTS),
  limit: z.number().int(),
  /** The address fragment searched (lower case), or null. */
  q: z.string().nullable(),
  /** The listed accounts with no volume in the window, shown on their own (never ranked with the others). */
  noVolume: z.boolean(),
});
export type LeaderboardRequest = z.infer<typeof leaderboardRequestSchema>;

/** `glance`: four counts of the window, each said once. */
export const leaderboardGlanceSchema = z.object({
  window: fileWindowSchema,
  listed: z.number().int(),
  /** Listed accounts with a volume in the window. */
  traded: z.number().int(),
  /** Listed accounts with no volume in the window. */
  noVolume: z.number().int(),
  /** Addresses the data indexer ranks over the window, and when it computed it; null for a window it does not rank. */
  ranked: z.object({ count: z.number().int(), rankedAt: z.number().int().nullable() }).nullable(),
  /** The ROI floor and the listed accounts above it in the window. */
  roiFloor: z.object({ value: z.number(), volume: z.number(), eligible: z.number().int() }),
});

/** A choice of the table the source cannot give, with the reason in words. */
const choiceSchema = <T extends z.ZodTypeAny>(value: T) => z.object({ value, available: z.boolean(), reason: z.string().nullable() });

export const leaderboardRowSchema = addressMarksSchema.extend({
  rank: z.number().int(),
  address: z.string(),
  /** Result over the window: the file's PnL for `listed`, realized minus fees for `ranked`. */
  result: z.number(),
  volume: z.number(),
  /** `listed` only, above the floor. */
  roi: z.number().nullable(),
  roiReason: z.string().nullable(),
  /** The account value in the ranking file, read at `accountReadAt`; null when the file does not list the address. */
  account: z.number().nullable(),
  /** `ranked` only. */
  fills: z.number().int().nullable(),
  roundTrips: z.number().int().nullable(),
  winRate: z.number().nullable(),
  winRateReason: z.string().nullable(),
  /** Result divided by volume: not a return. */
  netPerVolume: z.number().nullable(),
});
export type LeaderboardRow = z.infer<typeof leaderboardRowSchema>;

export const leaderboardTableSchema = z.object({
  source: z.enum(LEADERBOARD_SOURCES),
  window: fileWindowSchema,
  sort: z.enum(LEADERBOARD_SORTS),
  sorts: z.array(choiceSchema(z.enum(LEADERBOARD_SORTS))),
  windows: z.array(choiceSchema(fileWindowSchema)),
  /** Rows the ranking holds for this choice (after the search), and how many this answer gives. */
  total: z.number().int(),
  /** The most rows this source can give. */
  max: z.number().int(),
  /** The search was applied; when not, why. */
  search: z.object({ applied: z.boolean(), reason: z.string().nullable() }),
  rankedAt: z.number().int().nullable(),
  accountReadAt: z.number().int().nullable(),
  rows: z.array(leaderboardRowSchema),
});
export type LeaderboardTable = z.infer<typeof leaderboardTableSchema>;

/**
 * `staying`: for each pair of windows, how many of the N largest gains of one are also among the N largest of the other
 * (among the listed accounts that traded in both windows' lists), and how many are in all four.
 */
export const leaderboardStayingSchema = z.object({
  top: z.number().int(),
  pairs: z.array(z.object({ a: fileWindowSchema, b: fileWindowSchema, count: z.number().int() })),
  allFour: z.number().int(),
});

export const tradersLeaderboardSchema = z.object({
  request: leaderboardRequestSchema,
  glance: blockSchema(leaderboardGlanceSchema),
  table: blockSchema(leaderboardTableSchema),
  staying: blockSchema(leaderboardStayingSchema),
});
export type TradersLeaderboard = z.infer<typeof tradersLeaderboardSchema>;
