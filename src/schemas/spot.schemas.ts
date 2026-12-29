import { z } from 'zod';

/**
 * Schéma de validation pour les paramètres de requête de marketSpot (GET)
 */
export const marketSpotGetSchema = z.object({
  query: z.object({
    token: z.string().optional(),
    pair: z.string().optional(),
    sortBy: z.enum(['volume', 'marketCap', 'change24h', 'name', 'price']).optional().default('volume'),
    sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
    limit: z.string().regex(/^\d+$/).transform(Number).refine(val => val > 0 && val <= 1000, {
      message: 'Limit must be between 1 and 1000'
    }).optional().default(20),
    page: z.string().regex(/^\d+$/).transform(Number).refine(val => val >= 1, {
      message: 'Page must be a positive number (starting from 1)'
    }).optional().default(1),
  }),
  params: z.object({}),
});

/**
 * Schéma de validation pour les paramètres de requête de globalSpotStats (GET)
 */
export const globalSpotStatsGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/**
 * Schéma de validation pour les paramètres de requête d'auction (GET)
 */
export const auctionGetSchema = z.object({
  query: z.object({
    status: z.enum(['active', 'completed', 'upcoming']).optional(),
    token: z.string().optional(),
  }),
  params: z.object({}),
});

/** `GET /spot/overview` takes no parameter: the lists and their sizes are the server's, so every client sees the same page. */
export const spotOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /spot/markets` takes no parameter: every pair is in the answer, the page filters and sorts it. */
export const spotMarketsGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /spot/book-hours` takes no parameter: the pairs are picked by volume, one read and one copy exist. */
export const spotBookHoursGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /spot/tokens` takes no parameter: every token is in the answer, the page filters and sorts it. */
export const spotTokensGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /spot/launches` takes no parameter: every sale is in the answer, the page filters and sorts it. */
export const spotLaunchesGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** A token of `GET /spot/token/:index` is asked for by its index, never by its name. */
export const spotTokenParamsSchema = z.object({
  index: z
    .string()
    .regex(/^\d{1,6}$/, 'The index of a token is a number')
    .transform(Number),
});

export const spotTokenGetSchema = z.object({
  query: z.object({}),
  params: spotTokenParamsSchema,
});

/** `pair`: how Hyperliquid names one of the token's pairs, `@107` or `PURR/USDC`. */
export const spotTokenCandlesQuerySchema = z.strictObject({
  pair: z.string().regex(/^(@\d{1,6}|[A-Za-z0-9]{1,16}\/[A-Za-z0-9]{1,16})$/, 'A spot pair is @ and a number, or BASE/QUOTE'),
  interval: z.enum(['1h', '1d']).default('1h'),
});

export const spotTokenCandlesGetSchema = z.object({
  query: spotTokenCandlesQuerySchema,
  params: spotTokenParamsSchema,
});

/** `GET /spot/order-flow` takes no parameter. */
export const spotOrderFlowGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});
