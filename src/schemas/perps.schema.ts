import { z } from 'zod';
import { FUNDING_HEAT_DAYS, FUNDING_HEAT_DEFAULT_DAYS, FUNDING_HISTORY_DAYS, FUNDING_HISTORY_DEFAULT_DAYS } from '../constants/perps.funding-history';
import { OI_HISTORY_DEFAULT_HOURS, OI_HISTORY_HOURS } from '../constants/perps.oi';
import { oiScopeSchema } from '../contracts/perps/oi';
import { liquidationsMarketWindowSchema, liquidationsPeriodSchema, liquidationsScopeSchema } from '../contracts/perps/liquidations';
import { POSITIONING_DEFAULT_HOURS, POSITIONING_HOURS } from '../constants/perps.positioning';
import { leaderboardByRankingSchema, leaderboardWindowSchema } from '../contracts/perps/positioning';
import { LIQUIDITY_HISTORY_DEFAULT_HOURS, LIQUIDITY_HISTORY_HOURS } from '../constants/perps.liquidity';
import { liquidityScopeSchema, liquiditySortSchema } from '../contracts/perps/liquidity';
import { PRICE_HISTORY_DEFAULT_HOURS, PRICE_HISTORY_HOURS } from '../constants/perps.market';
import { ORDER_FLOW_DEFAULT_WINDOW } from '../constants/perps.order-flow';
import { orderFlowWindowSchema } from '../contracts/perps/order-flow';
import { LIQUIDATION_COIN_PATTERN } from './liquidations.schema';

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

/** `GET /perps/funding` takes no parameter: the floors, the lists and the windows are the server's, so every client sees the same page. */
export const perpsFundingGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** Query of `GET /perps/liquidations`: one of four periods and one of three scopes, so the answers are twelve and no more. */
export const perpsLiquidationsQuerySchema = z.object({
  period: liquidationsPeriodSchema.default('24h'),
  scope: liquidationsScopeSchema.default('all'),
});
export type PerpsLiquidationsQuery = z.infer<typeof perpsLiquidationsQuerySchema>;

export const perpsLiquidationsGetSchema = z.object({
  query: perpsLiquidationsQuerySchema,
  params: z.object({}),
});

/**
 * Query of `GET /perps/liquidations/market`: a market's id in one of the shapes the table holds, checked
 * for form here and against the list of known markets by the service, and one of three windows.
 */
export const perpsLiquidationsMarketQuerySchema = z.object({
  market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
  window: liquidationsMarketWindowSchema.default('24h'),
});
export type PerpsLiquidationsMarketQuery = z.infer<typeof perpsLiquidationsMarketQuerySchema>;

export const perpsLiquidationsMarketGetSchema = z.object({
  query: perpsLiquidationsMarketQuerySchema,
  params: z.object({}),
});

/** `GET /perps/oi` takes no parameter: the floors, the lists and the windows are the server's, so every client sees the same page. */
export const perpsOiGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/**
 * A window as it comes in a query string (`hours=168`, `days=14`), checked against the list the answers are
 * made for: anything else is refused, so a cache never holds a window nobody planned for.
 */
function windowQuery<T extends number>(name: string, allowed: readonly T[]): z.ZodType<T, string> {
  const byText = new Map(allowed.map((value) => [String(value), value]));
  return z.string().transform((value, ctx) => {
    const window = byText.get(value);
    if (window === undefined) {
      ctx.addIssue({ code: 'custom', message: `${name} must be one of ${allowed.join(', ')}` });
      return z.NEVER;
    }
    return window;
  });
}

/**
 * Query of `GET /perps/oi/history`: one of three perimeters or one market (a market's id in one of the shapes
 * the table holds, checked for form here and against the market list by the service), never both, and one of
 * five windows. Without `scope` and `market` the perimeter is `all`.
 */
export const perpsOiHistoryQuerySchema = z
  .object({
    scope: oiScopeSchema.optional(),
    market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market').optional(),
    hours: windowQuery('hours', OI_HISTORY_HOURS).default(OI_HISTORY_DEFAULT_HOURS),
  })
  .refine((query) => query.scope === undefined || query.market === undefined, { message: 'Give a scope or a market, not both' })
  .transform((query) => ({
    subject: query.market !== undefined ? { market: query.market } : { scope: query.scope ?? ('all' as const) },
    hours: query.hours,
  }));
export type PerpsOiHistoryQuery = z.infer<typeof perpsOiHistoryQuerySchema>;

export const perpsOiHistoryGetSchema = z.object({
  query: perpsOiHistoryQuerySchema,
  params: z.object({}),
});

/** Query of `GET /perps/funding/heat`: one of two windows, so the answers are two and no more. */
export const perpsFundingHeatQuerySchema = z.object({
  days: windowQuery('days', FUNDING_HEAT_DAYS).default(FUNDING_HEAT_DEFAULT_DAYS),
});

export const perpsFundingHeatGetSchema = z.object({
  query: perpsFundingHeatQuerySchema,
  params: z.object({}),
});

/**
 * Query of `GET /perps/funding/history`: one market (an id in one of the shapes the table holds, checked for
 * form here and against the market list by the service) and one of four windows.
 */
export const perpsFundingHistoryQuerySchema = z.object({
  market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
  days: windowQuery('days', FUNDING_HISTORY_DAYS).default(FUNDING_HISTORY_DEFAULT_DAYS),
});

export const perpsFundingHistoryGetSchema = z.object({
  query: perpsFundingHistoryQuerySchema,
  params: z.object({}),
});

/** Query of `GET /perps/positioning`: one of three windows (24 h, 7 d, 30 d), 7 d by default. */
export const perpsPositioningQuerySchema = z.object({
  hours: windowQuery('hours', POSITIONING_HOURS).default(POSITIONING_DEFAULT_HOURS),
});

export const perpsPositioningGetSchema = z.object({
  query: perpsPositioningQuerySchema,
  params: z.object({}),
});

/** Query of `GET /perps/positioning/coin`: one market (checked for form here, against the market list by the service) and one of three windows. */
export const perpsPositioningCoinQuerySchema = z.object({
  market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
  hours: windowQuery('hours', POSITIONING_HOURS).default(POSITIONING_DEFAULT_HOURS),
});

export const perpsPositioningCoinGetSchema = z.object({
  query: perpsPositioningCoinQuerySchema,
  params: z.object({}),
});

/** Query of `GET /perps/positioning/market`: one market (checked for form here, against the market list by the service). */
export const perpsPositioningMarketQuerySchema = z.object({
  market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
});

export const perpsPositioningMarketGetSchema = z.object({
  query: perpsPositioningMarketQuerySchema,
  params: z.object({}),
});

/** Query of `GET /perps/positioning/leaderboard`: one of three windows ranked by result or by volume (7 d by result by default): six rankings and no more. */
export const perpsPositioningLeaderboardQuerySchema = z.object({
  window: leaderboardWindowSchema.default('7d'),
  by: leaderboardByRankingSchema.default('pnl'),
});

export const perpsPositioningLeaderboardGetSchema = z.object({
  query: perpsPositioningLeaderboardQuerySchema,
  params: z.object({}),
});

/** `GET /perps/positioning/hip3-leaderboard` takes no parameter: one ranking. */
export const perpsPositioningHip3LeaderboardGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** Query of `GET /perps/order-flow`: one of two windows (1 h, 24 h), 24 h by default; anything else is refused (a 400). */
export const perpsOrderFlowQuerySchema = z.object({
  window: orderFlowWindowSchema.default(ORDER_FLOW_DEFAULT_WINDOW),
});

export const perpsOrderFlowGetSchema = z.object({
  query: perpsOrderFlowQuerySchema,
  params: z.object({}),
});

/**
 * Query of `GET /perps/liquidity`: a scope (`top`: the 48 markets read every 5 minutes, `all`: every market) and a
 * sort (`depth50` the deepest within 50 bp, `spread` the tightest, `cost100k` the cheapest $100 K order), the top
 * scope by depth by default. Six answers and no more, so a shared copy is never keyed on anything else.
 */
export const perpsLiquidityQuerySchema = z.object({
  scope: liquidityScopeSchema.default('top'),
  sort: liquiditySortSchema.default('depth50'),
});

export const perpsLiquidityGetSchema = z.object({
  query: perpsLiquidityQuerySchema,
  params: z.object({}),
});

/**
 * Query of `GET /perps/liquidity/market`: one market (checked for form here, against the market list by the service)
 * and the order its rank is counted in, the deepest within 50 bp by default (the list's own default).
 */
export const perpsLiquidityMarketQuerySchema = z.object({
  market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
  sort: liquiditySortSchema.default('depth50'),
});

export const perpsLiquidityMarketGetSchema = z.object({
  query: perpsLiquidityMarketQuerySchema,
  params: z.object({}),
});

/** Query of `GET /perps/liquidity/history`: one market (checked for form here, against the market list by the service) and one of three windows (24 h, 7 d, 30 d), 7 d by default. */
export const perpsLiquidityHistoryQuerySchema = z.object({
  market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
  hours: windowQuery('hours', LIQUIDITY_HISTORY_HOURS).default(LIQUIDITY_HISTORY_DEFAULT_HOURS),
});

export const perpsLiquidityHistoryGetSchema = z.object({
  query: perpsLiquidityHistoryQuerySchema,
  params: z.object({}),
});

/**
 * `GET /perps/market/:id`: the market the page is about (checked for form here, against the market list by the
 * service: a market it does not list is a 404) and the window of its large trades (1 h or 24 h, 24 h by default;
 * anything else is a 400). A HIP-3 id has a colon (`xyz:SP500`).
 */
export const perpsMarketParamsSchema = z.object({
  id: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
});

export const perpsMarketQuerySchema = z.object({
  window: orderFlowWindowSchema.default(ORDER_FLOW_DEFAULT_WINDOW),
});

export const perpsMarketGetSchema = z.object({
  query: perpsMarketQuerySchema,
  params: perpsMarketParamsSchema,
});

/** Query of `GET /perps/price/history`: one market (checked for form here, against the market list by the service) and one of three windows (24 h, 7 d, 30 d), 7 d by default. */
export const perpsPriceHistoryQuerySchema = z.object({
  market: z.string().trim().regex(LIQUIDATION_COIN_PATTERN, 'Invalid market'),
  hours: windowQuery('hours', PRICE_HISTORY_HOURS).default(PRICE_HISTORY_DEFAULT_HOURS),
});

export const perpsPriceHistoryGetSchema = z.object({
  query: perpsPriceHistoryQuerySchema,
  params: z.object({}),
});

/** `GET /perps/stop-book` takes no parameter: the three markets are the server's. */
export const perpsStopBookGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});
