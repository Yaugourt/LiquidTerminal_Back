import { z } from 'zod';
import { stakingSchema } from './shared';
import { addressSchema, daySchema, hypeBlockSchema, hypePageSchema, nullableNumber } from './status';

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

const curveSchema = z.object({
  holders: z.number().int(),
  hype: z.number(),
  /** What the largest `rank` addresses hold together, the first rank first. */
  points: z.array(z.object({ rank: z.number().int(), hype: z.number(), share: z.number() })),
});
/** How much of the HYPE held by addresses sits in the largest ones. An address is not a person: one person can hold several. */
export const supplyConcentrationSchema = z.object({
  /** Every address with a balance (spot and staked). */
  all: curveSchema,
  /** The same without the addresses of `leftOut`: HYPE on HyperEVM, the Assistance Fund's, and the address that does not circulate. */
  others: curveSchema,
  leftOut: z.array(z.object({ address: addressSchema, hype: z.number() })),
});

const launchStateSchema = z.object({ wallets: z.number().int(), launchHype: z.number() });
/**
 * What the wallets of the launch distribution hold today on HyperCore, spot and staked. MOVED IS NOT SOLD: HYPE sent to
 * HyperEVM or to another wallet of the same person reads as gone from the wallet. Checked once a day.
 */
export const supplyLaunchSchema = z.object({
  /** Wallets of the distribution, those looked up in the holder lists, and those left out, each with its launch balance. */
  recipients: z.number().int(),
  checked: z.number().int(),
  leftOut: z.array(z.object({ address: addressSchema, launchHype: z.number() })),
  /** By launch balance, the largest first; `minHype` is the smallest of the class. */
  classes: z.array(
    z.object({
      minHype: z.number(),
      wallets: z.number().int(),
      launchHype: z.number(),
      hype: z.number(),
      stakedHype: z.number(),
      /** What is left: `none` under 1 % of the launch balance, `part` under 90 %, `same` 90 % to 110 %, `more` over. */
      states: z.object({ none: launchStateSchema, part: launchStateSchema, same: launchStateSchema, more: launchStateSchema }),
    })
  ),
  totals: z.object({ launchHype: z.number(), hype: z.number(), stakedHype: z.number(), states: z.object({ none: launchStateSchema, part: launchStateSchema, same: launchStateSchema, more: launchStateSchema }) }),
  /** The launch wallet that holds the most today. */
  largestNow: z.object({ address: addressSchema, launchHype: z.number(), hype: z.number() }).nullable(),
  /** When the launch distribution was read; the block's `readAt` is the time of the holder lists. */
  tokenReadAt: z.number().int(),
});

/** What the Assistance Fund buys each day beside what staking pays out in a day. */
export const supplyBuysVsRewardsSchema = z.object({
  from: daySchema,
  to: daySchema,
  /** UTC days read whole, oldest first, at most the last 30; the others are in `missingDays`. */
  days: z.array(z.object({ day: daySchema, boughtHype: z.number() })),
  missingDays: z.array(daySchema),
  meanBoughtHype: z.number(),
  /**
   * ESTIMATE of one day of staking rewards: the active stake x Hyperliquid's own yearly rate (`predictedApr`, weighted by
   * stake) / 365, at the reading of the validators. One figure for every day: the past rates are not kept anywhere.
   */
  rewards: z.object({
    perDayHype: z.number(),
    /** The part that does not go to the address that does not circulate. Null without its delegations. */
    outsidePerDayHype: nullableNumber,
    activeStakeHype: z.number(),
    rewardYearEstimate: z.number(),
    readAt: z.number().int(),
  }),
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
  concentration: hypeBlockSchema(supplyConcentrationSchema),
  launch: hypeBlockSchema(supplyLaunchSchema),
  buysVsRewards: hypeBlockSchema(supplyBuysVsRewardsSchema),
});
export type HypeSupply = z.infer<typeof hypeSupplySchema>;
export type SupplyGlance = z.infer<typeof supplyGlanceSchema>;
export type SupplyWalk = z.infer<typeof supplyWalkSchema>;
export type SupplyValues = z.infer<typeof supplyValuesSchema>;
export type SupplyStaking = z.infer<typeof supplyStakingSchema>;
export type SupplyGenesis = z.infer<typeof supplyGenesisSchema>;
export type SupplyCohorts = z.infer<typeof supplyCohortsSchema>;
export type SupplyTopHolders = z.infer<typeof supplyTopHoldersSchema>;
export type SupplyConcentration = z.infer<typeof supplyConcentrationSchema>;
export type SupplyLaunch = z.infer<typeof supplyLaunchSchema>;
export type SupplyBuysVsRewards = z.infer<typeof supplyBuysVsRewardsSchema>;
