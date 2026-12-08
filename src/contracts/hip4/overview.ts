import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip4CategoryRowSchema, hip4DeployerRowSchema, hip4MarketRowSchema } from './digest';

/**
 * What `GET /hip4/overview` answers inside the standard `{ success: true, data }` envelope: the figures of the HIP-4
 * Overview, one block per panel. Units and the envelope of a block (`status`, `readAt`, `source`, `reasons`, `data`)
 * are those of the Perpetuals Overview (`contracts/perps/overview.ts`): `readAt` is when the oldest input of the block
 * was read upstream, `data` is null exactly when `status` is `unavailable`, absence is `null`.
 *
 * The answer carries no build time: its ETag is a hash of the whole body, so a poll that finds the same figures gets
 * a 304. The times that matter are `asOf` and each block's `readAt`.
 */

/** A market of a list: its row, and whether it is still open or waiting for its result. */
export const hip4OverviewMarketSchema = hip4MarketRowSchema.extend({
  /** `awaiting`: the closing time has passed and Hyperliquid still lists the market (its result is not in yet). */
  status: z.enum(['live', 'awaiting']),
});
export type Hip4OverviewMarket = z.infer<typeof hip4OverviewMarketSchema>;

/** `glance`: the ribbon. All of it comes from one reading of the list and of the contexts. */
export const hip4GlanceSchema = z.object({
  marketsOpen: z.object({ total: z.number().int(), questions: z.number().int(), isolated: z.number().int() }),
  outcomesOpen: z.number().int(),
  /** Contracts traded in 24 h over the markets that have a context; null when none has. */
  contracts24h: z.number().nullable(),
  /** USDC locked. `method: 'ours'`: the sum is our own method (`collateralOf`), not a figure Hyperliquid gives. */
  collateralUsdc: z.object({ value: z.number().nullable(), method: z.literal('ours') }),
  /** Markets closing within 1 h, 24 h, 7 d (each window contains the one before), after 7 d, and the ones no key gives a closing time for. */
  closes: z.object({ h1: z.number().int(), h24: z.number().int(), d7: z.number().int(), later: z.number().int(), noKey: z.number().int() }),
  /** Markets whose closing time has passed and that Hyperliquid still lists. A true 0 is a fact. */
  awaiting: z.number().int(),
  /** The ten markets with the most contracts, over all contracts; null when the contracts are unknown or 0. */
  top10Share: z.number().nullable(),
});
export type Hip4Glance = z.infer<typeof hip4GlanceSchema>;

/** `mostTraded`: the markets with the most contracts, and those with the most collateral. Two sorts by a named measure, never editorial. */
export const hip4MostTradedSchema = z.object({
  byContracts: z.array(hip4OverviewMarketSchema),
  byCollateral: z.array(hip4OverviewMarketSchema),
});
export type Hip4MostTraded = z.infer<typeof hip4MostTradedSchema>;

export const hip4ByCategorySchema = z.object({ rows: z.array(hip4CategoryRowSchema) });
export type Hip4ByCategory = z.infer<typeof hip4ByCategorySchema>;

export const hip4ByDeployerSchema = z.object({ rows: z.array(hip4DeployerRowSchema) });
export type Hip4ByDeployer = z.infer<typeof hip4ByDeployerSchema>;

/** `closingSoon`: the next closings, the nearest first. */
export const hip4ClosingSoonSchema = z.object({ rows: z.array(hip4OverviewMarketSchema) });
export type Hip4ClosingSoon = z.infer<typeof hip4ClosingSoonSchema>;

export const hip4OverviewSchema = z.object({
  /** When each input of the figures was read, epoch ms; null when this answer was made without it. */
  asOf: z.object({ marketsAt: z.number().int().nullable(), contextsAt: z.number().int().nullable(), templatesAt: z.number().int().nullable() }),
  glance: blockSchema(hip4GlanceSchema),
  /** Fills, fees and users of the last days: a later unit reads them, the block says so. */
  activity: blockSchema(z.never()),
  /** The biggest moves in 24 h: a later unit reads the prices they need. */
  moves: blockSchema(z.never()),
  mostTraded: blockSchema(hip4MostTradedSchema),
  byCategory: blockSchema(hip4ByCategorySchema),
  byDeployer: blockSchema(hip4ByDeployerSchema),
  closingSoon: blockSchema(hip4ClosingSoonSchema),
  /** The latest results: a later unit builds the settlement tracker they need. */
  latestSettled: blockSchema(z.never()),
});
export type Hip4Overview = z.infer<typeof hip4OverviewSchema>;
