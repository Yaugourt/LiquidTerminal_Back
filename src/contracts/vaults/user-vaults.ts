import { z } from 'zod';
import { flowWindowSchema, gainWindowSchema, readSetSchema } from './overview';
import { vaultWindowSchema } from './shared';
import { addressSchema, countAndUsdSchema, nullableNumber, vaultsBlockSchema, vaultsPageSchema } from './status';

/** `GET /vaults/user-vaults?page=&limit=&window=&sort=&order=&q=&size=&age=&deposits=&read=&closed=&leader=`. Units and rules: `status.ts`. */

export const SIZE_KEYS = ['1m', '100k', '10k', '1k', 'under1k', 'empty'] as const;
export const AGE_KEYS = ['under30d', '30to90d', '90to180d', '180to365d', '1to2y', 'over2y'] as const;
export const TABLE_SORTS = ['value', 'name', 'gain', 'gainAll', 'return', 'netFlow', 'leaderShare', 'age'] as const;

const withShare = countAndUsdSchema.extend({ share: nullableNumber });

export const userGlanceSchema = z.object({
  open: z.number().int(),
  usd: z.number(),
  empty: z.number().int(),
  worth10k: withShare,
  topTen: z.object({ usd: z.number(), share: nullableNumber }),
  topFifty: z.object({ usd: z.number(), share: nullableNumber }),
  topHundred: z.object({ usd: z.number(), share: nullableNumber }),
  /** `[n, share of the value held by the n largest]`, on ranks spread evenly on a log scale, from the largest vault to every open one. Empty when they hold nothing. */
  concentration: z.array(z.tuple([z.number().int(), z.number()])),
  /** Of the open vaults, in days from creation to the read of the list. */
  medianAgeDays: nullableNumber,
  medianAgeDaysWorth10k: nullableNumber,
  newestCreatedAt: z.number().int().nullable(),
  oldestCreatedAt: z.number().int().nullable(),
});

const readWindow = z.object({
  flow: flowWindowSchema.pick({ netUsd: true, in: true, out: true }),
  gain: gainWindowSchema.pick({ netUsd: true, gained: true, lost: true }),
});
export const userReadSchema = z.object({
  set: readSetSchema,
  windows: z.object({ day: readWindow, week: readWindow, month: readWindow }),
  /** `share`: of the value of the vaults read. */
  depositsOff: withShare,
  depositsOn: withShare,
});

export const userAgesSchema = z.object({
  classes: z.array(withShare.extend({ key: z.enum(AGE_KEYS) })),
  underOneYear: withShare,
});

/**
 * What became of the vaults opened each UTC quarter, from the first to the one of the reading, none missing (a quarter
 * without a vault counts 0). The only block that counts the closed vaults. The list gives no closing date: a quarter says
 * how many of its vaults are closed today, never when they closed.
 */
export const userCohortsSchema = z.object({
  /** An open vault worth this or more is in `openLarge`, else in `openSmall`. */
  floorUsd: z.number(),
  quarters: z.array(
    z.object({
      /** First instant of the quarter. */
      from: z.number().int(),
      closed: z.number().int(),
      openSmall: z.number().int(),
      openLarge: z.number().int(),
    })
  ),
});

/** The leader's own part of the vault, the vaults read only. `share`: of the value of the vaults read. */
export const userLeaderSharesSchema = z.object({
  read: z.number().int(),
  classes: z.array(withShare.extend({ key: z.enum(['under10', '10to25', '25to50', '50to99', 'over99']) })),
  /** 5.5 % or less: at the 5 % a leader must keep. */
  atMinimum: withShare,
  overHalf: withShare,
});

/** Gain since creation, deposits left out, of the open vaults worth `floorUsd` or more. */
export const userGainsSchema = z.object({
  floors: z.array(
    z.object({
      floorUsd: z.number(),
      vaults: z.number().int(),
      netUsd: z.number(),
      gained: countAndUsdSchema,
      lost: countAndUsdSchema,
      /** From the largest losses to the largest gains; `none` is under one cent. They add up to `vaults`. */
      classes: z.array(countAndUsdSchema.extend({ key: z.enum(['loss1m', 'loss100k', 'loss10k', 'lossUnder10k', 'none', 'gainUnder10k', 'gain10k', 'gain100k', 'gain1m']) })),
    })
  ),
});

/** Leader ADDRESSES (two may be one person) with two open vaults or more, worth `floorUsd` or more together. */
export const userLeadersSchema = z.object({
  /** Addresses that lead an open vault. */
  leaders: z.number().int(),
  floorUsd: z.number(),
  several: countAndUsdSchema.extend({ leaders: z.number().int() }),
  mostVaults: z.number().int(),
  rows: z.array(z.object({ leader: addressSchema, vaults: z.number().int(), usd: z.number() })),
});

export const userVaultRowSchema = z.object({
  address: addressSchema,
  name: z.string(),
  leader: addressSchema,
  valueUsd: z.number(),
  createdAt: z.number().int(),
  closed: z.boolean(),
  /** Of the window asked, deposits left out. Null on a closed vault. */
  gainUsd: nullableNumber,
  gainSinceCreationUsd: nullableNumber,
  /** Only for a vault read one by one; null on the others: fold these columns unless `read=true`. */
  reading: z
    .object({
      readAt: z.number().int(),
      netFlowUsd: nullableNumber,
      return: nullableNumber,
      returnReason: z.string().nullable(),
      leaderShare: z.number(),
      depositsOpen: z.boolean(),
    })
    .nullable(),
});
export const userTableSchema = z.object({
  window: vaultWindowSchema,
  sort: z.enum(TABLE_SORTS),
  order: z.enum(['asc', 'desc']),
  page: z.number().int(),
  limit: z.number().int(),
  /** Open vaults that match the filters. Closed ones, added by `closed=true`, are never counted. */
  openMatches: z.number().int(),
  hasMore: z.boolean(),
  rows: z.array(userVaultRowSchema),
});

export const vaultsUserVaultsSchema = z.object({
  page: vaultsPageSchema,
  glance: vaultsBlockSchema(userGlanceSchema),
  read: vaultsBlockSchema(userReadSchema),
  ages: vaultsBlockSchema(userAgesSchema),
  cohorts: vaultsBlockSchema(userCohortsSchema),
  leaderShares: vaultsBlockSchema(userLeaderSharesSchema),
  /** The only block the parameters change. */
  table: vaultsBlockSchema(userTableSchema),
  gains: vaultsBlockSchema(userGainsSchema),
  leaders: vaultsBlockSchema(userLeadersSchema),
});
export type VaultsUserVaults = z.infer<typeof vaultsUserVaultsSchema>;
export type UserVaultRow = z.infer<typeof userVaultRowSchema>;
