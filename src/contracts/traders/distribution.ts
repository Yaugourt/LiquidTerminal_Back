import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { neverTradedSchema } from './overview';

/**
 * What `GET /traders/distribution` answers inside `{ success: true, data }`: how the accounts listed in Hyperliquid's
 * ranking file split by size, and how many of them hold the value, the volume, the gains and the losses, for the four
 * windows of the file at once. Every figure is of the listed accounts only, never of all of Hyperliquid. No address and
 * no name. Accounts are placed in a size class by their value now, not before they traded. Dollars are USD, shares
 * fractions.
 */

const windowsOf = <T extends z.ZodTypeAny>(schema: T) => z.object({ day: schema, week: schema, month: schema, allTime: schema });

export const distributionGlanceSchema = z.object({
  listed: z.number().int(),
  valueListed: z.number(),
  median: z.number(),
  mean: z.number(),
  atZero: z.number().int(),
  /** The accounts that never traded, with their share of the value listed. */
  neverTraded: neverTradedSchema.extend({ valueShare: z.number().nullable() }),
  /** The listed accounts worth $1M or more, and their shares of the listed accounts and value. */
  millionPlus: z.object({ accounts: z.number().int(), value: z.number(), accountShare: z.number().nullable(), valueShare: z.number().nullable() }),
});

export const distributionSizesSchema = z.object({
  classes: z.array(
    z.object({
      key: z.string(),
      min: z.number(),
      max: z.number().nullable(),
      accounts: z.number().int(),
      value: z.number(),
      atZero: z.number().int(),
      accountShare: z.number().nullable(),
      valueShare: z.number().nullable(),
      neverTraded: neverTradedSchema,
      /**
       * Vaults among the class's accounts, a count only; null without the vault list. The value of an account includes its
       * vault deposits, so what a listed vault holds is counted in its depositors' accounts as well.
       */
      vaults: z.number().int().nullable(),
    })
  ),
});

const measureSchema = z.object({
  /** The accounts the measure counts (listed; that traded; in gain; in loss) and their total. */
  population: z.number().int(),
  total: z.number(),
  /** The fewest accounts that hold half of the total; null with no total. */
  half: z.number().int().nullable(),
  /** The share held by the N largest; null when N reaches the population (it would be all of it). */
  tops: z.array(z.object({ top: z.number().int(), share: z.number().nullable() })),
});
export const distributionConcentrationSchema = z.object({
  /** The accounts worth more than $0. */
  value: measureSchema,
  /** The same without the accounts that never traded. */
  valueTraded: measureSchema,
  windows: windowsOf(z.object({ volume: measureSchema, gains: measureSchema, losses: measureSchema })),
});

export const distributionResultBySizeSchema = z.object({
  windows: windowsOf(
    z.object({
      traded: z.number().int(),
      classes: z.array(z.object({ key: z.string(), traded: z.number().int(), inGain: z.number().int(), inLoss: z.number().int(), net: z.number(), volume: z.number() })),
    })
  ),
});

export const RESULT_CLASS_KINDS = ['loss', 'zero', 'gain'] as const;
export const distributionSpreadSchema = z.object({
  nearZeroUsd: z.number(),
  windows: windowsOf(
    z.object({
      traded: z.number().int(),
      median: z.number().nullable(),
      /** Results strictly within `nearZeroUsd` of zero, zero included. */
      nearZero: z.number().int(),
      atZero: z.number().int(),
      /** Result classes, the largest loss first; an open end is null. A result on an edge goes to the larger size. */
      classes: z.array(z.object({ kind: z.enum(RESULT_CLASS_KINDS), min: z.number().nullable(), max: z.number().nullable(), accounts: z.number().int(), sum: z.number() })),
    })
  ),
});

export const tradersDistributionSchema = z.object({
  glance: blockSchema(distributionGlanceSchema),
  sizes: blockSchema(distributionSizesSchema),
  concentration: blockSchema(distributionConcentrationSchema),
  resultBySize: blockSchema(distributionResultBySizeSchema),
  spread: blockSchema(distributionSpreadSchema),
});
export type TradersDistribution = z.infer<typeof tradersDistributionSchema>;
