import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip3CollateralSchema, hip3DexDigestSchema } from './digest';
import { hip3RegistrationsByMonthSchema } from './registrations';

/**
 * What `GET /hip3/dexs` (the DEXs tab) and `GET /hip3/dexs/:dex` (the page of one DEX) answer inside the standard
 * `{ success: true, data }` envelope. Units and the envelope of a block (`status`, `readAt`, `source`, `reasons`,
 * `data`) are those of the Perpetuals Overview (`contracts/perps/overview.ts`): `readAt` is when the oldest input of
 * the block was read upstream, `data` is null exactly when `status` is `unavailable`, absence is `null`, never 0; a
 * true zero (a halted DEX's volume) stays 0.
 *
 * Units, the same on both answers: dollars are `...Usd`, HYPE is `...Hype`, shares are fractions (0.978 is 97.8 %),
 * `usedPct` is a percent (39.03 is 39.03 %), `gapBp` is basis points, times are epoch milliseconds. Addresses are
 * public chain addresses and are returned whole, as `perpDexs` writes them.
 *
 * A role (`deployer`, `feeRecipient`, `oracleUpdater`) that is `null` is held by nobody, unless the block says
 * `HIP3_ROLES_NOT_READ` (the caps copy predates the roles): then it was not read.
 */

const nullableNumber = z.number().nullable();
const count = z.number().int();

/** The roles an address can hold on a DEX. */
export const hip3RoleSchema = z.enum(['deployer', 'feeRecipient', 'oracleUpdater', 'subDeployer']);
export type Hip3Role = z.infer<typeof hip3RoleSchema>;

/** A permission of `perpDexs.subDeployers` and the addresses it was given to. */
export const hip3SubDeployerPermissionSchema = z.object({ permission: z.string(), addresses: z.array(z.string()) });
export type Hip3SubDeployerPermission = z.infer<typeof hip3SubDeployerPermissionSchema>;

/* ---- Figures the digest works out per DEX, shared by the tab and the page ---- */

/** The live markets of a DEX split by growth mode (Hyperliquid's lower-fee regime of a new market), from the `allPerpMetas` copy. */
export const hip3GrowthGroupSchema = z.object({ markets: count, volumeUsd: z.number(), oiUsd: z.number() });
export const hip3GrowthFlowSchema = z.object({
  growth: hip3GrowthGroupSchema,
  standard: hip3GrowthGroupSchema,
  /** Live markets the `allPerpMetas` copy does not list: in neither group, so in neither share. */
  unlisted: count,
  /** The growth part of the volume and of the open interest of the two groups added up; null when they add up to 0. */
  volumeShare: nullableNumber,
  oiShare: nullableNumber,
});
export type Hip3GrowthFlow = z.infer<typeof hip3GrowthFlowSchema>;

/** A market near its own open interest cap. `usedPct` is its open interest over its cap, in percent. */
export const hip3CapMarketSchema = z.object({ market: z.string(), oiUsd: nullableNumber, capUsd: z.number(), usedPct: z.number() });
export type Hip3CapMarket = z.infer<typeof hip3CapMarketSchema>;

/**
 * The caps of the live markets of a DEX (the rows' `capUsd` and `capUsedPct`: the caps copy, which is always on, with
 * no need of the DEX ceilings). A market with no cap of its own, or a cap of 0, has no use figure and is left out.
 */
export const hip3MarketCapsSchema = z.object({
  /** Live markets whose cap is above 0. */
  liveWithCap: count,
  /** Of them, those that use at least half of their cap. */
  overHalf: count,
  /** The market that uses most of its cap, ties to the larger open interest then the id; null when no live market has a cap. */
  fullest: hip3CapMarketSchema.nullable(),
  /** The markets nearest their cap, the fullest first (eight at most). */
  nearest: z.array(hip3CapMarketSchema),
});
export type Hip3MarketCaps = z.infer<typeof hip3MarketCapsSchema>;

/** How many listed markets use each margin mode; `mode: null` is the markets whose `allPerpMetas` entry carries none, which is not a mode of its own. */
export const hip3MarginModeCountSchema = z.object({ mode: z.string().nullable(), markets: count });
export type Hip3MarginModeCount = z.infer<typeof hip3MarginModeCountSchema>;

/** A live market's mark against its oracle price. */
export const hip3WideGapSchema = z.object({ market: z.string(), gapBp: z.number(), oiUsd: nullableNumber });
export type Hip3WideGap = z.infer<typeof hip3WideGapSchema>;

/** One live market of a DEX, for a chart that shows every one of them: rolling 24 h volume, open interest, and its gap to the oracle (signed, basis points, null when a price is missing). */
export const hip3LiveMarketSchema = z.object({ market: z.string(), volumeUsd: nullableNumber, oiUsd: nullableNumber, gapBp: nullableNumber });
export type Hip3LiveMarket = z.infer<typeof hip3LiveMarketSchema>;

/** What the digest works out for one DEX beyond the Overview's row (the Overview does not carry it). */
export const hip3DexDetailSchema = z.object({
  /** Null without the `allPerpMetas` copy. */
  growthFlow: hip3GrowthFlowSchema.nullable(),
  /** Null without the caps copy. */
  marketCaps: hip3MarketCapsSchema.nullable(),
  /** Null without the `allPerpMetas` copy. The most frequent mode first, ties by name, the markets with none last. */
  marginModes: z.array(hip3MarginModeCountSchema).nullable(),
  /** The widest oracle gaps of the live markets by absolute gap, ties to the larger open interest then the id (eight at most). */
  widestGaps: z.array(hip3WideGapSchema),
  /** Every live market, the largest open interest first. */
  liveMarkets: z.array(hip3LiveMarketSchema),
});
export type Hip3DexDetail = z.infer<typeof hip3DexDetailSchema>;

/* ---- Pieces of the reference copies as the answers show them ---- */

/** The open interest cap of a whole DEX (the ceilings copy, off only with `PERPS_OI_LIMITS_ENABLED=false`). `usedPct` and `roomUsd` are null when the cap is 0. */
export const hip3DexCapSchema = z.object({ totalUsd: z.number(), usedPct: nullableNumber, roomUsd: nullableNumber });
export type Hip3DexCap = z.infer<typeof hip3DexCapSchema>;

/** A deployer's stake, as `delegatorSummary` gave it at `readAt`. `stale` is that time being past the registry's limit. */
export const hip3StakeSchema = z.object({
  delegatedHype: z.number(),
  pendingWithdrawalHype: z.number(),
  nPendingWithdrawals: count,
  readAt: count,
  stale: z.boolean(),
});
export type Hip3Stake = z.infer<typeof hip3StakeSchema>;

/** What the registrations digest says of one DEX. `last30d` is over the 30 days before the digest's read. */
export const hip3DexRegistrationsSchema = z.object({
  registered: count,
  failed: count,
  last30d: z.object({ registered: count, failed: count }),
  /** The first successful registration on the DEX, epoch ms; null when the digest holds none for it. */
  firstAt: count.nullable(),
});
export type Hip3DexRegistrations = z.infer<typeof hip3DexRegistrationsSchema>;

/* ---- GET /hip3/dexs ---- */

/** One DEX of the registry table: active or halted, every one of them. */
export const hip3DexRowSchema = hip3DexDigestSchema.pick({ dex: true, fullName: true, status: true, collateral: true, markets: true, volumeUsd: true, oiUsd: true, volumeShare: true, oiShare: true, volumeRank: true, oiRank: true, growth: true, feeScale: true }).extend({
  /** The data indexer's fees and trades of the last 24 hours over the DEX's markets; 0 for a halted DEX (a fact), null when not read. */
  feesUsd: nullableNumber,
  trades: nullableNumber,
  /** The DEX's own cap and how much of it its open interest uses; null while the ceilings are off or the copy has none for it. */
  cap: hip3DexCapSchema.nullable(),
  /** The fullest market against its own cap (`marketCaps.fullest`), null when no live market has a cap or there is no caps copy. */
  fullestMarket: hip3CapMarketSchema.nullable(),
  /** Live markets using at least half of their cap; null without the caps copy. */
  marketsOverHalf: count.nullable(),
  /** Markets of the DEX that have a cap of their own (`perpDexs.assetToStreamingOiCap`), live or not; null without the caps copy. */
  marketsWithCap: count.nullable(),
  deployer: z.string().nullable(),
  feeRecipient: z.string().nullable(),
  oracleUpdater: z.string().nullable(),
  subDeployers: z.array(hip3SubDeployerPermissionSchema).nullable(),
  /** The delegated stake of the DEX's deployer, HYPE (two DEX of one deployer show the same figure); null when not read. */
  stakeHype: nullableNumber,
  /** `perpDexStatus.totalNetDeposit`, dollars; null when not read. */
  netDepositUsd: nullableNumber,
  /** The creation of the DEX: its first successful registration with a `schema` (null for the DEX the feed holds no such row for). */
  createdAt: count.nullable(),
  /** The first successful registration of any market on the DEX. */
  firstRegisteredAt: count.nullable(),
  registrations: z.object({ registered: count, failed: count }).nullable(),
});
export type Hip3DexRow = z.infer<typeof hip3DexRowSchema>;
export const hip3DexRegistrySchema = z.object({ rows: z.array(hip3DexRowSchema) });
export type Hip3DexRegistry = z.infer<typeof hip3DexRegistrySchema>;

/** `ribbon`: the headline cells of the tab. */
export const hip3DexsRibbonSchema = z.object({
  dexes: z.object({ active: count, halted: count }),
  markets: z.object({ listed: count, live: count, halted: count }),
  /** Growth-mode markets over the live markets the metas copy lists; null without it or with none live. */
  growthShare: nullableNumber,
  /** Distinct deployer addresses (nine for the ten DEX of 2026-12-07); null without the roles. */
  deployersDistinct: count.nullable(),
  /** Delegated HYPE added over the distinct deployers (one address counted once); null when no deployer's stake was read. */
  stakeHype: nullableNumber,
  /** Deployers whose stake was read, of those the DEX name. */
  deployersWithStake: count.nullable(),
  /** The two DEX that use most of their own cap, the fullest first; null while the ceilings are off or have no copy. */
  fullestCaps: z.array(z.object({ dex: z.string(), usedPct: z.number() })).nullable(),
});
export type Hip3DexsRibbon = z.infer<typeof hip3DexsRibbonSchema>;

/** `growth`: the growth-mode split of every DEX and of all of them together (the live markets of the active DEX). */
export const hip3DexsGrowthSchema = z.object({
  total: hip3GrowthFlowSchema,
  rows: z.array(
    z.object({
      dex: z.string(),
      status: z.enum(['active', 'halted']),
      growth: hip3DexDigestSchema.shape.growth,
      feeScale: hip3DexDigestSchema.shape.feeScale,
      /** A halted DEX has no live market: its groups are 0 as a fact. */
      flow: hip3GrowthFlowSchema.nullable(),
    })
  ),
});
export type Hip3DexsGrowth = z.infer<typeof hip3DexsGrowthSchema>;

/** One role an address holds on one DEX. `permissions` is the sub-deployer permissions of the address on that DEX, empty for the other roles. */
export const hip3AddressRoleSchema = z.object({ dex: z.string(), role: hip3RoleSchema, permissions: z.array(z.string()) });
export type Hip3AddressRole = z.infer<typeof hip3AddressRoleSchema>;

/** `addresses`: every address that serves two or more DEX, in any role; the case of an address does not matter for the comparison. */
export const hip3DexsAddressesSchema = z.object({
  /** Distinct addresses of the whole registry, shared or not (44 on 2026-12-07). */
  distinct: count,
  rows: z.array(z.object({ address: z.string(), dexes: z.array(z.string()), roles: z.array(hip3AddressRoleSchema) })),
});
export type Hip3DexsAddresses = z.infer<typeof hip3DexsAddressesSchema>;

/** `stake`: the stake of each deployer address and the DEX it serves; `requiredHype` is the rule the front draws its line from. */
export const hip3DexsStakeSchema = z.object({
  requiredHype: z.number(),
  rows: z.array(
    z.object({
      address: z.string(),
      dexes: z.array(z.string()),
      /** Null when the stake of this deployer was not read yet. */
      stake: hip3StakeSchema.nullable(),
    })
  ),
});
export type Hip3DexsStake = z.infer<typeof hip3DexsStakeSchema>;

/** `liveMarkets`: every live market of every active DEX, the DEXs in the order of `registry`. A halted DEX has none and no entry. */
export const hip3DexsLiveMarketsSchema = z.object({ dexes: z.array(z.object({ dex: z.string(), markets: z.array(hip3LiveMarketSchema) })) });
export type Hip3DexsLiveMarkets = z.infer<typeof hip3DexsLiveMarketsSchema>;

export const hip3DexsSchema = z.object({
  /** When the answer was built, epoch ms, and the id of the market snapshot it was built from. */
  updatedAt: count,
  seq: count.nullable(),
  ribbon: blockSchema(hip3DexsRibbonSchema),
  /** Every DEX of the registry, the active ones first by volume, then the halted ones by code. Hiding the halted ones is the front's. */
  registry: blockSchema(hip3DexRegistrySchema),
  growth: blockSchema(hip3DexsGrowthSchema),
  addresses: blockSchema(hip3DexsAddressesSchema),
  stake: blockSchema(hip3DexsStakeSchema),
  liveMarkets: blockSchema(hip3DexsLiveMarketsSchema),
  /** The attempts to register a market, month by month (the same block as `GET /hip3/auctions`). */
  registrationsByMonth: blockSchema(hip3RegistrationsByMonthSchema),
});
export type Hip3Dexs = z.infer<typeof hip3DexsSchema>;

/* ---- GET /hip3/dexs/:dex ---- */

/** `identity`: who the DEX is and whether it trades. A halted DEX answers like any other. */
export const hip3DexIdentitySchema = z.object({
  dex: z.string(),
  fullName: z.string().nullable(),
  status: z.enum(['active', 'halted']),
  collateral: hip3CollateralSchema.nullable(),
  deployer: z.string().nullable(),
  createdAt: count.nullable(),
  firstRegisteredAt: count.nullable(),
  marketsListed: count,
  marketsLive: count,
  marketsHalted: count,
  /**
   * For a halted DEX, the minute the events journal first saw it halted (epoch ms), from the journal alone: null when it
   * has no halt event for the DEX (halted before the journal began, or the halt is still being confirmed), never a
   * guessed date. Null for an active DEX.
   */
  haltedSince: count.nullable(),
  /** Why `haltedSince` is null for a halted DEX (`HIP3_HALTED_SINCE_NOT_SEEN`, `HIP3_EVENTS_NOT_STARTED`, `HIP3_EVENTS_NO_COPY`, `HIP3_EVENTS_OFF`); null otherwise. */
  haltedSinceReason: z.string().nullable(),
});
export type Hip3DexIdentity = z.infer<typeof hip3DexIdentitySchema>;

/** `ribbon` of the page: activity, fees, stake, net deposit and registrations of the DEX. */
export const hip3DexRibbonSchema = z.object({
  volumeUsd: nullableNumber,
  oiUsd: nullableNumber,
  /** The DEX's part of the HIP-3 volume and open interest (0 for a halted DEX). */
  volumeShare: nullableNumber,
  oiShare: nullableNumber,
  /** Its place among the active DEX by volume; null for a halted DEX. */
  rank: z.object({ position: count, of: count }).nullable(),
  /** Volume over open interest; null when the open interest is 0 or unknown. */
  volumeOverOi: nullableNumber,
  feesUsd: nullableNumber,
  trades: nullableNumber,
  /** Markets the fee figures cover (the live markets that have a provider row, and every halted one). */
  feesMarkets: count,
  /** Fees over the provider's own volume of the same markets, basis points; null when either is. */
  feeRateBp: nullableNumber,
  feesPerTradeUsd: nullableNumber,
  cap: hip3DexCapSchema.nullable(),
  stake: hip3StakeSchema.extend({ requiredHype: z.number() }).nullable(),
  netDepositUsd: nullableNumber,
  registrations: hip3DexRegistrationsSchema.nullable(),
});
export type Hip3DexRibbon = z.infer<typeof hip3DexRibbonSchema>;

/** `caps` of the page: the DEX's cap and how near its markets are to their own. */
export const hip3DexCapsSchema = z.object({
  dex: hip3DexCapSchema.nullable(),
  /** Markets with a cap of their own, live or not (`perpDexs`); null when that copy has none. */
  marketsWithCap: count.nullable(),
  marketsListed: count,
  marketCaps: hip3MarketCapsSchema,
});
export type Hip3DexCaps = z.infer<typeof hip3DexCapsSchema>;

/** One market of the DEX. A halted market has volume, open interest, fees and trades of 0 (a fact) and no price, funding, gap, cap use or category. */
export const hip3MarketRowSchema = z.object({
  /** The Perpetuals market id (`xyz:SP500`): the front links the Perpetuals market page with it. */
  id: z.string(),
  name: z.string(),
  /** `live` has a row in the market snapshot, `halted` is delisted, `not_read` is listed and not halted but no source gave it a row yet. */
  status: z.enum(['live', 'halted', 'not_read']),
  category: z.string().nullable(),
  volumeUsd: nullableNumber,
  oiUsd: nullableNumber,
  capUsd: nullableNumber,
  /** Open interest over the market's own cap, in percent; null when the cap is absent or 0. */
  capUsedPct: nullableNumber,
  /** The hourly funding rate over a year, in percent. */
  fundingYr: nullableNumber,
  gapBp: nullableNumber,
  feesUsd: nullableNumber,
  trades: nullableNumber,
  maxLeverage: nullableNumber,
  markPx: nullableNumber,
  oraclePx: nullableNumber,
  marginMode: z.string().nullable(),
  /** In growth mode; null without the metas copy or for a market it does not list. */
  growth: z.boolean().nullable(),
  feeScale: nullableNumber,
  /** When the deployer last changed the fee scale; null when the metas entry carries no time. */
  feeScaleChangedAt: count.nullable(),
  /** The market's funding multiplier (`perpDexs.assetToFundingMultiplier`); null when the DEX gives none for it. */
  fundingMultiplier: nullableNumber,
});
export type Hip3MarketRow = z.infer<typeof hip3MarketRowSchema>;
export const hip3DexMarketsSchema = z.object({
  /** Every listed market: the live ones by open interest, then the not-read ones, then the halted ones, each by id. */
  rows: z.array(hip3MarketRowSchema),
});
export type Hip3DexMarkets = z.infer<typeof hip3DexMarketsSchema>;

/** `oracle` of the page: how far the live markets' marks sit from their oracle prices. `markets` is 0 and every figure null when no market is live. */
export const hip3DexOracleSchema = z.object({
  /** A market is counted "over" when its absolute gap is above this, in basis points. */
  thresholdBp: z.number(),
  markets: count,
  compared: count,
  staleRows: count,
  medianBp: nullableNumber,
  weighted: hip3DexDigestSchema.shape.gap.shape.weighted,
  over: z.object({ count, oiUsd: z.number() }),
  largestOi: hip3DexDigestSchema.shape.gap.shape.largestOi,
  widest: z.array(hip3WideGapSchema),
});
export type Hip3DexOracle = z.infer<typeof hip3DexOracleSchema>;

/** `settings` of the page: what the deployer set on the DEX. */
export const hip3DexSettingsSchema = z.object({
  collateral: hip3CollateralSchema.nullable(),
  growth: hip3DexDigestSchema.shape.growth,
  growthFlow: hip3GrowthFlowSchema.nullable(),
  feeScale: hip3DexDigestSchema.shape.feeScale,
  marginModes: z.array(hip3MarginModeCountSchema),
  /** Each distinct funding multiplier over the markets of the DEX that have one, the most frequent first; null without the caps copy's funding fields. */
  fundingMultipliers: z.array(z.object({ value: z.number(), markets: count })).nullable(),
  /** `oiSzCapPerPerp` as Hyperliquid reports it, its unit not asserted (20 billion on xyz, 10 billion on the others, against a documented 1 billion); null while the ceilings are off. */
  szCapPerPerp: nullableNumber,
  maxTransferUsd: nullableNumber,
  marketsWithCap: count.nullable(),
  marketsListed: count,
  netDepositUsd: nullableNumber,
});
export type Hip3DexSettings = z.infer<typeof hip3DexSettingsSchema>;

/** An address that holds a role, and the other DEX it holds one on. */
export const hip3RoleHolderSchema = z.object({ address: z.string(), alsoOn: z.array(z.string()) });
export const hip3SubDeployerHolderSchema = hip3RoleHolderSchema.extend({ permissions: z.array(z.string()) });
export type Hip3RoleHolder = z.infer<typeof hip3RoleHolderSchema>;
export type Hip3SubDeployerHolder = z.infer<typeof hip3SubDeployerHolderSchema>;

/** `roles` of the page. A role nobody holds is `null`; the sub-deployers are grouped by address with the permissions each was given. */
export const hip3DexRolesViewSchema = z.object({
  deployer: hip3RoleHolderSchema.nullable(),
  feeRecipient: hip3RoleHolderSchema.nullable(),
  oracleUpdater: hip3RoleHolderSchema.nullable(),
  subDeployers: z.array(hip3SubDeployerHolderSchema),
});
export type Hip3DexRolesView = z.infer<typeof hip3DexRolesViewSchema>;

export const hip3DexPageSchema = z.object({
  updatedAt: count,
  seq: count.nullable(),
  identity: blockSchema(hip3DexIdentitySchema),
  ribbon: blockSchema(hip3DexRibbonSchema),
  caps: blockSchema(hip3DexCapsSchema),
  markets: blockSchema(hip3DexMarketsSchema),
  oracle: blockSchema(hip3DexOracleSchema),
  settings: blockSchema(hip3DexSettingsSchema),
  roles: blockSchema(hip3DexRolesViewSchema),
});
export type Hip3DexPage = z.infer<typeof hip3DexPageSchema>;
