import { z } from 'zod';
import { stakingSchema } from './shared';
import { addressSchema, hypeBlockSchema, hypePageSchema, nullableNumber } from './status';

/** `GET /hype/supply`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

export const supplyGlanceSchema = z.object({
  circulatingHype: z.number(),
  circulatingShareOfMax: z.number(),
  totalHype: z.number(),
  totalShareOfMax: z.number(),
  maxHype: z.number(),
  emissionsReserveHype: z.number(),
  emissionsReserveShareOfMax: z.number(),
  removedFromMaxHype: z.number(),
  removedShareOfMax: z.number(),
  /** Balance on HyperCore of the HyperEVM system address (HYPE that is on HyperEVM). It circulates: the share is of circulating. */
  systemAddress: z.object({ address: addressSchema, hype: z.number(), shareOfCirculating: nullableNumber, readAt: z.number().int() }).nullable(),
});

/** From the maximum to the circulating supply, in order. Every `hype` is positive; `sign` says how a row counts. */
export const supplyWalkSchema = z.object({
  rows: z.array(
    z.object({
      key: z.enum(['max', 'removedFromMaxSupply', 'total', 'emissionsReserve', 'nonCirculatingAddress', 'heldByAssistanceFund', 'zeroAddress', 'deadAddress', 'otherNonCirculating', 'circulating']),
      sign: z.enum(['start', 'minus', 'subtotal', 'result']),
      hype: z.number(),
      shareOfMax: z.number(),
      address: addressSchema.nullable(),
    })
  ),
  /** The walk's result less Hyperliquid's own circulating figure; 0 up to rounding. */
  residualHype: z.number(),
});

export const supplyValuesSchema = z.object({
  /** Mark of HYPE/USDC the values are made with, and when it was read. */
  priceUsd: z.number(),
  priceReadAt: z.number().int(),
  rows: z.array(
    z.object({
      /** `max` is the fully diluted value, `circulating` the market cap. No valuation multiple is given. */
      key: z.enum(['max', 'total', 'circulating', 'staked', 'heldByAssistanceFund', 'emissionsReserve']),
      hype: z.number(),
      usd: z.number(),
    })
  ),
});

export const supplyStakingSchema = stakingSchema.extend({
  /** What two addresses delegate, each a fact with its own read time. Null when not read. */
  nonCirculatingAddressDelegated: z.object({ address: addressSchema, hype: z.number(), readAt: z.number().int() }).nullable(),
  assistanceFundDelegated: z.object({ address: addressSchema, hype: z.number(), readAt: z.number().int() }).nullable(),
});

export const supplyGenesisSchema = z.object({
  recipients: z.number().int(),
  totalHype: z.number(),
  shareOfMax: z.number(),
  /** Balances at launch of 1,000,000 HYPE or more, largest first. No address is labelled. */
  largest: z.array(z.object({ address: addressSchema, hype: z.number(), shareOfMax: z.number() })),
  largestTotal: z.object({ hype: z.number(), shareOfMax: z.number() }),
  others: z.object({ recipients: z.number().int(), hype: z.number(), shareOfMax: z.number() }),
});

export const supplyCohortsSchema = z.object({
  holders: z.number().int(),
  heldHype: z.number(),
  cohorts: z.array(
    z.object({
      key: z.enum(['whale', 'shark', 'dolphin', 'fish', 'shrimp']),
      /** Smallest balance of the tier, in HYPE (spot + staked). */
      minHype: z.number(),
      holders: z.number().int(),
      hype: z.number(),
      shareOfHeld: z.number(),
      /** System addresses counted in the tier (the HyperEVM system address and the Assistance Fund). */
      systemAddresses: z.number().int(),
    })
  ),
  /** Total supply less emissions reserve less what addresses hold. Null without the token read. The two reads are at different times. */
  reconciliation: z
    .object({
      totalHype: z.number(),
      emissionsReserveHype: z.number(),
      heldByAddressesHype: z.number(),
      gapHype: z.number(),
      /** Always `HYPE_CAUSE_NOT_ESTABLISHED`: write "cause not established", offer no explanation. */
      gapReason: z.string(),
      supplyReadAt: z.number().int(),
      holdersReadAt: z.number().int(),
    })
    .nullable(),
});

export const supplyTopHoldersSchema = z.object({
  rows: z.array(
    z.object({
      rank: z.number().int(),
      address: addressSchema,
      /** Only the two documented addresses have a role; every other one is null and gets no word. */
      role: z.enum(['hyperEvmSystemAddress', 'assistanceFund']).nullable(),
      /** Spot + staked. */
      hype: z.number(),
      stakedHype: z.number(),
      shareOfMax: nullableNumber,
    })
  ),
});

export const hypeSupplySchema = z.object({
  page: hypePageSchema,
  glance: hypeBlockSchema(supplyGlanceSchema),
  walk: hypeBlockSchema(supplyWalkSchema),
  values: hypeBlockSchema(supplyValuesSchema),
  staking: hypeBlockSchema(supplyStakingSchema),
  genesis: hypeBlockSchema(supplyGenesisSchema),
  cohorts: hypeBlockSchema(supplyCohortsSchema),
  topHolders: hypeBlockSchema(supplyTopHoldersSchema),
});
export type HypeSupply = z.infer<typeof hypeSupplySchema>;
export type SupplyGlance = z.infer<typeof supplyGlanceSchema>;
export type SupplyWalk = z.infer<typeof supplyWalkSchema>;
export type SupplyValues = z.infer<typeof supplyValuesSchema>;
export type SupplyStaking = z.infer<typeof supplyStakingSchema>;
export type SupplyGenesis = z.infer<typeof supplyGenesisSchema>;
export type SupplyCohorts = z.infer<typeof supplyCohortsSchema>;
export type SupplyTopHolders = z.infer<typeof supplyTopHoldersSchema>;
