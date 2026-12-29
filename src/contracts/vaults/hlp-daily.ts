import { z } from 'zod';
import { vaultsBlockSchema } from './status';

/**
 * `GET /vaults/hlp/daily`: what HLP earned each day against what was liquidated that day, and how many follow it against
 * what it is worth. Units and the shape of a block: `status.ts`.
 *
 * `results` costs no credit and is always kept. `followers` is a paid read behind `VAULTS_HLP_DAILY_ENABLED`, off by
 * default: off, it is `unavailable` with `HLP_DAILY_REASON.OFF` and the data source is not asked.
 */
export const HLP_DAILY_REASON = {
  /** The switch of the follower counts is off: they are not collected. */
  OFF: 'VAULTS_HLP_DAILY_OFF',
  /** The first record is not made yet. */
  WAITING: 'VAULTS_HLP_DAILY_WAITING',
  /** The data source answered with no row for HLP: it is not asked again. */
  NOT_COVERED: 'VAULTS_HLP_DAILY_NOT_COVERED',
  /** The data source answered with rows that hold no follower count: it is not asked again. */
  UNREADABLE: 'VAULTS_HLP_DAILY_UNREADABLE',
  /** The last record, or the last follower count in it, is more than two days old. */
  STALE: 'VAULTS_HLP_DAILY_STALE',
} as const;

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * One closed UTC day, from HLP's last reading of the day before (`from`) to its last of the day (`to`). Hyperliquid's readings
 * drift, so these are 16 to 32 hours and not the 24 of the calendar: both figures cover the same ones, and a page says it.
 */
export const hlpResultDaySchema = z.object({
  day: daySchema,
  from: z.number().int(),
  to: z.number().int(),
  /** What HLP gained or lost between the two, its inner vaults included, deposits and withdrawals out. */
  resultUsd: z.number(),
  /** What was liquidated on Hyperliquid over the same hours, both sides; null when our table does not cover them. */
  liquidatedUsd: z.number().nullable(),
});
export type HlpResultDay = z.infer<typeof hlpResultDaySchema>;

const groupSchema = z.object({ days: z.number().int(), up: z.number().int(), medianUsd: z.number() });
export const hlpResultsSchema = z.object({
  days: z.array(hlpResultDaySchema),
  /** Days with a result and no liquidated value: they are not drawn. */
  daysWithoutLiquidations: z.number().int(),
  /** Days between the first and the last that have no result: no reading of HLP that day, or readings too far apart. */
  daysMissing: z.number().int(),
  /** How far back our table of liquidations goes: the time of its oldest row, `at` null when it holds none. Null until the table was read. */
  liquidationsSince: z.object({ at: z.number().int().nullable() }).nullable(),
  /** The quarter of the days with most liquidations against the others; null under 20 days. */
  compare: z.object({ heavy: groupSchema.extend({ fromUsd: z.number() }), others: groupSchema }).nullable(),
});
export type HlpResults = z.infer<typeof hlpResultsSchema>;

export const hlpFollowersSchema = z.object({
  /** The last count of each day, as the data source counts them. */
  followers: z.array(z.object({ at: z.number().int(), count: z.number().int() })),
  /** The readings of HLP's value by Hyperliquid over the same time: daily lately, every two weeks before. */
  value: z.array(z.object({ at: z.number().int(), usd: z.number() })),
  /** Both lines between the first and the last value reading that has a count within a day of it; null without two. */
  change: z.object({ from: z.number().int(), to: z.number().int(), followers: z.tuple([z.number(), z.number()]), valueUsd: z.tuple([z.number(), z.number()]) }).nullable(),
});
export type HlpFollowers = z.infer<typeof hlpFollowersSchema>;

export const vaultsHlpDailySchema = z.object({ results: vaultsBlockSchema(hlpResultsSchema), followers: vaultsBlockSchema(hlpFollowersSchema) });
export type VaultsHlpDaily = z.infer<typeof vaultsHlpDailySchema>;
