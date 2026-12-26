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
