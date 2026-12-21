import { z } from 'zod';

/** `GET /builder-codes/overview` takes no parameter: the windows and the lengths of the lists are the server's, so every client sees the same page. */
export const builderCodesOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /builder-codes/builders?window=&sort=`: one window and one sort, each from a fixed list (an unknown value is a 400). */
export const builderCodesBuildersGetSchema = z.object({
  query: z.object({ window: z.enum(['1h', '24h', '7d', '30d']).optional(), sort: z.enum(['builderFees', 'volume', 'users', 'fills']).optional() }).strict(),
  params: z.object({}),
});

/** `GET /builder-codes/builders/:address?window=`: an address of 40 hex digits and one window (anything else is a 400). */
export const builderCodesBuilderGetSchema = z.object({
  query: z.object({ window: z.enum(['1h', '24h', '7d', '30d']).optional() }).strict(),
  params: z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }),
});

/** `GET /builder-codes/trends?range=`: one range from a fixed list (an unknown value is a 400). */
export const builderCodesTrendsGetSchema = z.object({
  query: z.object({ range: z.enum(['30d', '90d', '180d', 'all']).optional() }).strict(),
  params: z.object({}),
});
