import { z } from 'zod';

/** `GET /traders/overview` takes no parameter: every client sees the same page. */
export const tradersOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

const truthy = z.preprocess((value) => value === 'true' || value === '1' || value === true, z.boolean());

/**
 * `GET /traders/leaderboard`: the source, the window, the order, how many rows (25 at a time, up to 200 for the listed
 * accounts, 100 for the ranked addresses), an address fragment to search (hex only, lower cased), and the no-volume
 * switch of the listed accounts. Anything else is a 400 before anything is read.
 */
export const tradersLeaderboardQuerySchema = z.object({
  source: z.enum(['listed', 'ranked']).default('listed'),
  window: z.enum(['day', 'week', 'month', 'allTime']).default('week'),
  sort: z.enum(['gains', 'losses', 'volume', 'value', 'roi']).default('gains'),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  q: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(0x)?[0-9a-f]{1,40}$/, 'An address or a part of one')
    .optional(),
  noVolume: truthy.default(false),
});
export type TradersLeaderboardQuery = z.infer<typeof tradersLeaderboardQuerySchema>;

export const tradersLeaderboardGetSchema = z.object({
  query: tradersLeaderboardQuerySchema,
  params: z.object({}),
});

/** `GET /traders/activity`: the window of the hourly series and of the most active addresses. Anything else is a 400. */
export const tradersActivityQuerySchema = z.object({
  series: z.enum(['7d', '30d', 'all']).default('30d'),
  hours: z.coerce
    .number()
    .int()
    .refine((value): value is 1 | 4 | 12 | 24 | 168 => [1, 4, 12, 24, 168].includes(value), 'One of 1, 4, 12, 24, 168')
    .default(24),
});
export type TradersActivityQuery = z.infer<typeof tradersActivityQuerySchema>;

export const tradersActivityGetSchema = z.object({
  query: tradersActivityQuerySchema,
  params: z.object({}),
});

/** `GET /traders/distribution`: no parameter; the answer holds the four windows of the file. */
export const tradersDistributionQuerySchema = z.object({});
export const tradersDistributionGetSchema = z.object({
  query: tradersDistributionQuerySchema,
  params: z.object({}),
});

/** `GET /traders/exposure`: no parameter; the page pages its list in the browser. */
export const tradersExposureQuerySchema = z.object({});
export const tradersExposureGetSchema = z.object({
  query: tradersExposureQuerySchema,
  params: z.object({}),
});

/** `GET /traders/days`: no parameter; the answer holds every closed day kept. */
export const tradersDaysQuerySchema = z.object({});
export const tradersDaysGetSchema = z.object({
  query: tradersDaysQuerySchema,
  params: z.object({}),
});

/** `GET /traders/win-rate`: no parameter. */
export const tradersWinRateGetSchema = z.object({ query: z.object({}), params: z.object({}) });
