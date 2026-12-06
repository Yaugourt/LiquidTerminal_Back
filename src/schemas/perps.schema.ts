import { z } from 'zod';

/** A HIP-3 DEX name as Hyperliquid writes it (`xyz`, `flx`), or `native` for the main DEX. */
const dexName = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9_-]+$/);

/** At most this many DEX in one request: there are about ten today. */
const MAX_DEX_FILTERS = 20;

/**
 * Query of `GET /perps/markets`. `dex` may be repeated (`?dex=xyz&dex=native`),
 * `category` is one lower-case key. Both are optional; without them every
 * tradable market is returned. `dex` becomes a list without duplicates.
 */
export const perpsMarketsQuerySchema = z.object({
  dex: z
    .union([dexName, z.array(dexName).min(1).max(MAX_DEX_FILTERS)])
    .optional()
    .transform((value) => (value === undefined ? undefined : [...new Set(Array.isArray(value) ? value : [value])])),
  category: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[\p{L}\p{N} _&./-]+$/u)
    .optional(),
});
export type PerpsMarketsQuery = z.infer<typeof perpsMarketsQuerySchema>;

export const perpsMarketsGetSchema = z.object({
  query: perpsMarketsQuerySchema,
  params: z.object({}),
});

/** `GET /perps/overview` takes no parameter: the floors and the lists are the server's, so every client sees the same page. */
export const perpsOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /perps/series` takes no parameter: the markets followed are the Overview's lists, the same for every client. */
export const perpsSeriesGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});
