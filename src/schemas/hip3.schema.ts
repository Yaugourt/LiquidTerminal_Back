import { z } from 'zod';
import { HIP3_REGISTRATIONS_MAX_PAGE } from '../constants/hip3';
import { hip3EventKindSchema } from '../contracts/hip3/events';
import { hip3HistoryRangeSchema } from '../contracts/hip3/history';
import { registrationWindowSchema, registrationsQueryStatusSchema } from '../contracts/hip3/registrations';

/** `GET /hip3/overview` takes no parameter: the thresholds and the lists are the server's, so every client sees the same page. */
export const hip3OverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** A HIP-3 DEX code as Hyperliquid writes it (`xyz`, `km`), or the literal `none`: checked against the registry by the handler. */
const dexCode = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9_-]+$/);

/** `GET /hip3/dexs` takes no parameter: every client sees the same table. */
export const hip3DexsGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/**
 * `GET /hip3/dexs/:dex` and `GET /hip3/dexs/:dex/traders`: the DEX is a code of at most 32 letters, digits, `_` or `-`, checked against the registry by
 * the service (404 when unknown) before any key, copy or block exists. It takes no query.
 */
export const hip3DexParamsSchema = z.object({ dex: dexCode });
export type Hip3DexParams = z.infer<typeof hip3DexParamsSchema>;

export const hip3DexGetSchema = z.object({
  query: z.object({}),
  params: hip3DexParamsSchema,
});

/**
 * Query of `GET /hip3/registrations`. Every parameter is an enumeration, a DEX code checked against the registry
 * (404 when unknown) or a page number of at most `HIP3_REGISTRATIONS_MAX_PAGE`, so no value invents a key or a
 * range. A parameter repeated (`?status=ok&status=failed`) is refused.
 */
export const hip3RegistrationsQuerySchema = z.object({
  status: registrationsQueryStatusSchema.default('all'),
  dex: dexCode.optional(),
  window: registrationWindowSchema.default('all'),
  page: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().int().max(HIP3_REGISTRATIONS_MAX_PAGE))
    .default(1),
});
export type Hip3RegistrationsQuery = z.infer<typeof hip3RegistrationsQuerySchema>;

export const hip3RegistrationsGetSchema = z.object({
  query: hip3RegistrationsQuerySchema,
  params: z.object({}),
});

/**
 * Query of `GET /hip3/auctions`: the window of the registrations blocks and the number of past slots. Both are
 * enumerations (`history` is 20, 50 or 100, taken as the text of the number), so at most nine answers exist. A
 * parameter repeated, or any other value, is refused.
 */
export const hip3AuctionsQuerySchema = z.object({
  window: registrationWindowSchema.default('all'),
  history: z
    .enum(['20', '50', '100'])
    .transform((value) => Number(value) as 20 | 50 | 100)
    .default(20),
});
export type Hip3AuctionsQuery = z.infer<typeof hip3AuctionsQuerySchema>;

export const hip3AuctionsGetSchema = z.object({
  query: hip3AuctionsQuerySchema,
  params: z.object({}),
});

/** `GET /hip3/share` takes no parameter: one window, one copy, so no request can ask for another read. */
export const hip3ShareGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/**
 * Query of `GET /hip3/history` and `GET /hip3/dexs/:dex/history`: the range is an enumeration (`7d`, `30d`, `90d`,
 * `all`), so four views exist whatever a request invents; the default is the Overview's 30 days. A parameter
 * repeated, or any other value, is refused.
 */
export const hip3HistoryQuerySchema = z.object({ range: hip3HistoryRangeSchema.default('30d') });
export type Hip3HistoryQuery = z.infer<typeof hip3HistoryQuerySchema>;

export const hip3HistoryGetSchema = z.object({
  query: hip3HistoryQuerySchema,
  params: z.object({}),
});

export const hip3DexHistoryGetSchema = z.object({
  query: hip3HistoryQuerySchema,
  params: hip3DexParamsSchema,
});

/**
 * Query of `GET /hip3/events`: a DEX code (checked against the registry, 404 when unknown) and a kind (an enumeration,
 * 400 for any other word), both optional. A parameter repeated is refused, so the filters can only slice the
 * view and no value invents a key.
 */
export const hip3EventsQuerySchema = z.object({
  dex: dexCode.optional(),
  kind: hip3EventKindSchema.optional(),
});
export type Hip3EventsQueryParams = z.infer<typeof hip3EventsQuerySchema>;

export const hip3EventsGetSchema = z.object({
  query: hip3EventsQuerySchema,
  params: z.object({}),
});

/** `GET /hip3/off-hours` and `GET /hip3/new-market-volume` take no parameter. */
export const hip3RecordGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});
