import { z } from 'zod';
import { HIP4_DEPLOYER_NAME_MAX_LENGTH, HIP4_FILLS_LIMIT_MAX, HIP4_MARKETS_PAGE_SIZES, HIP4_SEARCH_MAX_LENGTH } from '../constants/hip4';
import { hip4CategorySchema } from '../contracts/hip4/digest';
import { hip4ResultDetailSchema, hip4ResultKindSchema, hip4SettledSortSchema } from '../contracts/hip4/settled';
import { hip4ClosesWindowSchema, hip4MarketSortSchema, hip4MarketStatusSchema, hip4SortDirSchema } from '../contracts/hip4/markets-tab';

/** `GET /hip4/overview` takes no parameter: the lists and their sizes are the server's, so every client sees the same page. */
export const hip4OverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /hip4/calibration` takes no parameter. */
export const hip4CalibrationGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /hip4/odds-moves` takes no parameter: both windows are in the one answer. */
export const hip4OddsMovesGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /hip4/activity` and `/activity/history` take no parameter: every client sees the same figures. */
export const hip4ActivityGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /hip4/deployers` takes no parameter: every client sees the same table. */
export const hip4DeployersGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/**
 * `GET /hip4/deployers/:venue`: the name of a deployer, as the registry spells it or in another case. At most
 * `HIP4_DEPLOYER_NAME_MAX_LENGTH` letters, digits, `_` or `-`, so a longer or stranger name is refused (400) before
 * anything is read; the service then checks it against the registry (404 when it is not an entry or `protocol`).
 */
export const hip4DeployerParamsSchema = z.object({
  venue: z
    .string()
    .trim()
    .min(1)
    .max(HIP4_DEPLOYER_NAME_MAX_LENGTH)
    .regex(/^[A-Za-z0-9_-]+$/),
});
export type Hip4DeployerParams = z.infer<typeof hip4DeployerParamsSchema>;

export const hip4DeployerGetSchema = z.object({
  query: z.object({}),
  params: hip4DeployerParamsSchema,
});

/**
 * `GET /hip4/fills?market=&deployer=&min=&kind=&limit=`, every parameter optional and at most once (a repeated one is a
 * 400). `market` is `question:<id>` or `outcome:<id>`, `deployer` a name of the shape of `:venue`, `min` a notional in
 * USDC, `kind` `trade` (the default) or `all`, `limit` 1 to `HIP4_FILLS_LIMIT_MAX` (the default). Shape only: the
 * service checks the market and the deployer against the market list.
 */
export const hip4FillsQuerySchema = z.object({
  market: z
    .string()
    .regex(/^(question|outcome):\d{1,9}$/)
    .transform((value) => {
      const [kind, id] = value.split(':');
      return { kind: kind as 'question' | 'outcome', id: Number(id) };
    })
    .optional(),
  deployer: hip4DeployerParamsSchema.shape.venue.optional(),
  min: z
    .string()
    .regex(/^\d{1,9}(\.\d{1,6})?$/)
    .transform(Number)
    .optional(),
  kind: z.enum(['trade', 'all']).optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(HIP4_FILLS_LIMIT_MAX))
    .optional(),
});

export const hip4FillsGetSchema = z.object({
  query: hip4FillsQuerySchema,
  params: z.object({}),
});

/**
 * `GET /hip4/markets?category=&deployer=&status=&closes=&q=&sort=&dir=&page=&size=`, every parameter optional and at
 * most once. Strict: a repeated, unknown or malformed parameter is a 400, so a filter that is not applied is never
 * answered as if it were. `deployer` has the shape of `:venue` (the service checks it against the registry), `q` at most
 * `HIP4_SEARCH_MAX_LENGTH` characters, `size` one of `HIP4_MARKETS_PAGE_SIZES`.
 */
export const hip4MarketsQuerySchema = z.strictObject({
  category: hip4CategorySchema.optional(),
  deployer: hip4DeployerParamsSchema.shape.venue.optional(),
  status: hip4MarketStatusSchema.optional(),
  closes: hip4ClosesWindowSchema.optional(),
  q: z.string().max(HIP4_SEARCH_MAX_LENGTH).optional(),
  sort: hip4MarketSortSchema.optional(),
  dir: hip4SortDirSchema.optional(),
  page: z
    .string()
    .regex(/^[1-9]\d{0,5}$/)
    .transform(Number)
    .optional(),
  size: z
    .enum(HIP4_MARKETS_PAGE_SIZES.map(String))
    .transform(Number)
    .optional(),
});

export const hip4MarketsGetSchema = z.object({
  query: hip4MarketsQuerySchema,
  params: z.object({}),
});

/**
 * `GET /hip4/settled`: every filter, the sort and the page of the table. A repeated parameter, an unknown one or a value
 * outside its set is a 400 before anything is read; the service then checks `deployer` (404 when neither the registry nor
 * a result carries the name).
 */
export const hip4SettledQuerySchema = z.strictObject({
  category: hip4CategorySchema.optional(),
  deployer: hip4DeployerParamsSchema.shape.venue.optional(),
  result: hip4ResultKindSchema.optional(),
  detail: hip4ResultDetailSchema.optional(),
  q: z.string().max(HIP4_SEARCH_MAX_LENGTH).optional(),
  sort: hip4SettledSortSchema.optional(),
  dir: hip4SortDirSchema.optional(),
  page: z
    .string()
    .regex(/^[1-9]\d{0,5}$/)
    .transform(Number)
    .optional(),
  size: z
    .enum(HIP4_MARKETS_PAGE_SIZES.map(String))
    .transform(Number)
    .optional(),
});

export const hip4SettledGetSchema = z.object({
  query: hip4SettledQuerySchema,
  params: z.object({}),
});

/**
 * `GET /hip4/market/:kind/:id`: a question or an outcome and its number (digits only). Anything else is a 400 before
 * anything is read; the service then resolves the pair against the market list and the results (404 when neither has it).
 */
export const hip4MarketParamsSchema = z.object({
  kind: z.enum(['question', 'outcome']),
  id: z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number),
});

export const hip4MarketGetSchema = z.object({
  query: z.object({}),
  params: hip4MarketParamsSchema,
});

/** `GET /hip4/market/:kind/:id/candles?outcome=`: the outcome of that market, required. A repeated or unknown parameter is a 400. */
export const hip4MarketCandlesQuerySchema = z.strictObject({
  outcome: z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number),
});

export const hip4MarketCandlesGetSchema = z.object({
  query: hip4MarketCandlesQuerySchema,
  params: hip4MarketParamsSchema,
});
