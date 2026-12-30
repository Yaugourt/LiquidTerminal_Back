import { z } from 'zod';

/**
 * The stored days of the linked projects (`project_tvl_day`): one TVL on Hyperliquid at 00:00 UTC a day, from the third-party
 * index, kept by us. The figures are the index's. Two of the blocks below divide it by HYPE's price at the same instant
 * (Hyperliquid's daily close of the day before): a deposit made in HYPE keeps its count when the price moves, a deposit in
 * stablecoins does not, and the index does not say which of the two a project holds.
 */

const count = z.number().int();
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** One project between its best stored day and the last one. */
export const projectsPeakRowSchema = z.object({
  projectId: count,
  title: z.string(),
  logo: z.string().nullable(),
  nowUsd: z.number(),
  peakUsd: z.number(),
  peakDay: daySchema,
  /** The first stored day: the best day is the best since then. */
  firstDay: daySchema,
  /** `nowUsd / peakUsd`, from 0 to 1. */
  share: z.number(),
});
export type ProjectsPeakRow = z.infer<typeof projectsPeakRowSchema>;

export const projectsWeekRowSchema = z.object({
  projectId: count,
  title: z.string(),
  logo: z.string().nullable(),
  /** Its TVL at each of `weekDays`; null when the day is not stored. */
  usd: z.array(z.number().nullable()),
  /** Its change over each week once counted in HYPE; null under the floor at the start, or without one of the two ends. */
  changes: z.array(z.number().nullable()),
});
export type ProjectsWeekRow = z.infer<typeof projectsWeekRowSchema>;

export const projectsHistorySchema = z.object({
  origin: z.literal('third-party-index'),
  /** The last stored day: a project without a point on it is in neither list. */
  to: daySchema,
  floorUsd: z.number(),
  /** The nearest to its best day first. A project whose best day is under the floor is counted apart. */
  peaks: z.array(projectsPeakRowSchema),
  underFloor: count,
  withoutPoint: count,
  /** 00:00 UTC of these days, oldest first: week `i` runs from `weekDays[i]` to `weekDays[i + 1]`. */
  weekDays: z.array(daySchema),
  /** HYPE's price at each of them; null when its close is not held. */
  hype: z.array(z.number().nullable()),
  /** The largest TVL first. A project with no week to show has no row. */
  weeks: z.array(projectsWeekRowSchema),
});
export type ProjectsHistory = z.infer<typeof projectsHistorySchema>;

/** Every stored day of one project, a slot a day from its first to its last. */
export const projectHistorySchema = z.object({
  origin: z.literal('third-party-index'),
  days: z.array(daySchema),
  /** Null on a day the index has no point for. */
  tvlUsd: z.array(z.number().nullable()),
  /** The same value divided by HYPE's price; null before HYPE traded (29 Nov 2024) and on a day without its close. */
  inHype: z.array(z.number().nullable()),
});
export type ProjectHistory = z.infer<typeof projectHistorySchema>;
