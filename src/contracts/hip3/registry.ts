import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { referenceSourceSchema } from '../perps/reference';

/**
 * The DEX registry copy the registry loop keeps in Redis (`constants/hip3.ts`), and what the reference reader hands
 * to the routes of the DEXs tab and of the DEX page. The loop writes the copy and the reader parses it back, so a
 * copy from another version is ignored rather than trusted. Money in dollars, stake in HYPE, times in epoch ms.
 */

const readAt = z.number().int();

/**
 * Who answered the call of an entry. Written only when the data indexer's relay did (`hypedexer`): an entry with no
 * `source` is Hyperliquid's own answer (every copy written before the relay was wired, and a fallback read), so an old
 * copy parses and keeps saying `hyperliquid`.
 */
const entrySource = referenceSourceSchema.optional();

/** What `perpDexStatus` said of one DEX, with the time of its own read. */
export const registryDexEntrySchema = z.object({
  readAt,
  source: entrySource,
  /** `totalNetDeposit`: what was deposited into the DEX minus what was withdrawn, dollars (a string in the answer). */
  netDepositUsd: z.number(),
});
export type RegistryDexEntry = z.infer<typeof registryDexEntrySchema>;

/** What `delegatorSummary` said of one deployer address, with the time of its own read. */
export const registryDeployerEntrySchema = z.object({
  readAt,
  source: entrySource,
  /** Staked with a validator, HYPE. */
  delegatedHype: z.number(),
  /** In the staking balance and not delegated, HYPE. */
  undelegatedHype: z.number(),
  /** Leaving the stake (a withdrawal in the queue), HYPE. */
  pendingWithdrawalHype: z.number(),
  nPendingWithdrawals: z.number().int(),
});
export type RegistryDeployerEntry = z.infer<typeof registryDeployerEntrySchema>;

/**
 * The copy. Every entry keeps the time of its own read: a call that failed leaves that entry as it was, with its older
 * time, so the copy never says an old figure is new.
 */
export const registryCopySchema = z.object({
  /** When the last pass began, epoch ms: its age says whether another is due. */
  readAt,
  /** True when every entry the pass wanted was read; false when a call failed or the weight gate stopped the pass (a retry follows soon). */
  complete: z.boolean(),
  /** By DEX code, every DEX the caps copy listed at the last pass (a DEX that left it leaves here). */
  dexes: z.record(z.string(), registryDexEntrySchema),
  /** By deployer address (kept whole), every distinct deployer of those DEX: one address can deploy several DEX. */
  deployers: z.record(z.string(), registryDeployerEntrySchema),
});
export type RegistryCopy = z.infer<typeof registryCopySchema>;

/** One entry as the routes read it: the figures, its own read time, and whether that time is past the stale limit. */
export const registryDexViewSchema = registryDexEntrySchema.extend({ stale: z.boolean() });
export const registryDeployerViewSchema = registryDeployerEntrySchema.extend({ stale: z.boolean() });

/** The registry piece: the entries of the copy, by DEX and by deployer address. */
export const hip3RegistryPieceSchema = z.object({
  dexes: z.record(z.string(), registryDexViewSchema),
  deployers: z.record(z.string(), registryDeployerViewSchema),
});
export type Hip3RegistryPiece = z.infer<typeof hip3RegistryPieceSchema>;

/** The roles and funding fields of one DEX, as the caps copy keeps them. A field is null when the copy predates it. */
export const hip3DexRolesSchema = z.object({
  fullName: z.string(),
  deployer: z.string().nullable(),
  oracleUpdater: z.string().nullable(),
  feeRecipient: z.string().nullable(),
  subDeployers: z.array(z.object({ permission: z.string(), addresses: z.array(z.string()) })).nullable(),
  fundingMultipliers: z.record(z.string(), z.number()).nullable(),
  fundingInterestRates: z.record(z.string(), z.number()).nullable(),
  fundingClamps: z.record(z.string(), z.number()).nullable(),
  /** Markets of the DEX that have an open interest cap of their own. */
  marketsWithCap: z.number().int(),
});
export type Hip3DexRoles = z.infer<typeof hip3DexRolesSchema>;

/** The caps piece: every DEX `perpDexs` lists, halted ones included. */
export const hip3CapsPieceSchema = z.object({ dexes: z.record(z.string(), hip3DexRolesSchema) });
export type Hip3CapsPiece = z.infer<typeof hip3CapsPieceSchema>;

/** The ceilings of one DEX, with the time of its own read. */
export const hip3DexLimitsSchema = z.object({
  readAt,
  totalOiCapUsd: z.number(),
  maxTransferUsd: z.number().nullable(),
  marketsWithCap: z.number().int(),
  /** `oiSzCapPerPerp` as Hyperliquid reports it, unit not asserted; null when the copy has none. */
  szCapPerPerp: z.number().nullable(),
});

/** The limits piece: the ceilings by DEX, and the DEX that have caps and no ceiling in the copy. */
export const hip3LimitsPieceSchema = z.object({ dexes: z.record(z.string(), hip3DexLimitsSchema), missing: z.array(z.string()) });
export type Hip3LimitsPiece = z.infer<typeof hip3LimitsPieceSchema>;

/** What the reference reader gives: three pieces, each its own block with a status, a read time and its reasons. */
export const hip3ReferenceSchema = z.object({
  registry: blockSchema(hip3RegistryPieceSchema),
  caps: blockSchema(hip3CapsPieceSchema),
  limits: blockSchema(hip3LimitsPieceSchema),
});
export type Hip3Reference = z.infer<typeof hip3ReferenceSchema>;
