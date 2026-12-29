import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /portfolio-margin/overview` answers inside the standard `{ success: true, data }` envelope: the figures of
 * the Portfolio margin page, one block per panel. The envelope of a block (`status`, `readAt`, `source`, `reasons`,
 * `data`) is the Perpetuals Overview's (`contracts/perps/overview.ts`): `readAt` is when the oldest input of the block was
 * read upstream, `data` is null exactly when `status` is `unavailable`, absence is `null`, a read 0 stays 0.
 *
 * Units: token amounts are in units of the token; dollars are estimates at the oracle price of the read (`usd` is null
 * when the reserve gives no price); rates are per year, at the read, as fractions (0.05 = 5 %); shares and utilization
 * are fractions; times are epoch milliseconds. Tokens the section leaves out (`PM_RETIRED_TOKENS`) are in no list and
 * no sum.
 */

const count = z.number().int();
const nullableNumber = z.number().nullable();

/** An amount of one token and its estimated value in dollars. */
export const pmTokenAmountSchema = z.object({ token: count, name: z.string(), amount: z.number(), usd: nullableNumber });
export type PmTokenAmount = z.infer<typeof pmTokenAmountSchema>;

/** A cap of the documentation, in units of the token: over every account and for one account. */
const capPairSchema = z.object({ global: z.number(), user: z.number() });

/** One reserve of the read. `role` follows the LTV the reserve gives: above 0 it is collateral, at 0 it is lent and borrowed. */
export const pmReserveRowSchema = z.object({
  token: count,
  name: z.string(),
  role: z.enum(['lent', 'collateral']),
  ltv: z.number(),
  /** The documentation's `0.5 + 0.5 * LTV`; null for a reserve that is not collateral. */
  liquidationThreshold: nullableNumber,
  oraclePx: nullableNumber,
  supplied: z.number(),
  suppliedUsd: nullableNumber,
  borrowed: z.number(),
  borrowedUsd: nullableNumber,
  /** Null for collateral: nobody borrows it, so its utilization and rates are not figures (the read carries a rate field nobody pays). */
  utilization: nullableNumber,
  borrowRate: nullableNumber,
  supplyRate: nullableNumber,
  /** Supplied minus borrowed, in units of the token (the reserve's `balance`); null for collateral. */
  freeLiquidity: nullableNumber,
  /** The caps of the documentation; null when it gives none for this token. */
  caps: z.object({ docName: z.string(), supply: capPairSchema.nullable(), borrow: capPairSchema.nullable() }).nullable(),
  /** The part of each global cap in use; null where there is no cap. */
  capUsed: z.object({ supply: nullableNumber, borrow: nullableNumber }),
});
export type PmReserveRow = z.infer<typeof pmReserveRowSchema>;

/** `reserves`: every reserve of the read, the lent ones first, each group by supplied dollars. */
export const pmReservesSchema = z.object({
  rows: z.array(pmReserveRowSchema),
  /** The page of the documentation the caps were read on, and the day. */
  capsSource: z.object({ page: z.string(), readAt: count }),
});
export type PmReserves = z.infer<typeof pmReservesSchema>;

const partsSchema = z.array(z.object({ token: count, name: z.string(), usd: z.number() }));

/** `glance`: the ribbon. Lent and collateral are two figures, never added together. */
export const pmGlanceSchema = z.object({
  /** Borrowed over every reserve, in dollars; null when a borrowed reserve has no price. */
  borrowed: z.object({ usd: nullableNumber, parts: partsSchema }),
  /** Supplied to the lent reserves, in dollars, and the part of it borrowed. */
  lent: z.object({ usd: nullableNumber, parts: partsSchema, borrowedShare: nullableNumber }),
  /** Supplied to the collateral reserves, in dollars. */
  collateral: z.object({ usd: nullableNumber, parts: partsSchema }),
  /** The accounts the scan found; null when it holds none. `coverage`: their debt over everything borrowed. */
  accounts: z.object({ found: count, withDebt: count, coverage: nullableNumber }).nullable(),
});
export type PmGlance = z.infer<typeof pmGlanceSchema>;

/** One account found by the scan. */
export const pmAccountRowSchema = z.object({
  address: z.string(),
  /** What it borrowed, in dollars. */
  debtUsd: z.number(),
  borrows: z.array(pmTokenAmountSchema),
  /** What it supplied of the collateral reserves. */
  collateral: z.array(pmTokenAmountSchema),
  collateralUsd: z.number(),
  /** What it supplied of the lent reserves. */
  lent: z.array(pmTokenAmountSchema),
  lentUsd: z.number(),
  /** Its short perpetual positions on the coin of a token it holds as collateral (a hedge); empty when it has none. */
  shorts: z.array(z.object({ coin: z.string(), size: z.number(), notionalUsd: z.number() })),
  /** Hyperliquid's portfolio margin ratio; null when it is not read for this account. */
  marginRatio: nullableNumber,
  ratioAt: count.nullable(),
  /** When its balances were read. */
  readAt: count,
});
export type PmAccountRow = z.infer<typeof pmAccountRowSchema>;

/** The figures of the accounts found by the scan: every one is a floor of the whole, never the whole. */
export const pmAccountStatsSchema = z.object({
  found: count,
  withDebt: count,
  /** Accounts that supply a lent reserve. */
  suppliers: count,
  debtUsd: z.number(),
  lentUsd: z.number(),
  /** The debt found over everything borrowed; null without the reserves. */
  coverage: nullableNumber,
  /** The share of the debt found held by the `of` largest borrowers; null when there is no debt. */
  topShare: z.object({ of: count, share: nullableNumber }),
  medianDebtUsd: nullableNumber,
  /** Addresses whose account mode the scan has checked. */
  checked: count,
  /** Borrowers whose margin ratio is read (the largest first). */
  ratiosRead: count,
});
export type PmAccountStats = z.infer<typeof pmAccountStatsSchema>;

/** `accounts`: the figures and the first page of each view. */
export const pmAccountsSchema = z.object({
  stats: pmAccountStatsSchema,
  /** Accounts with debt, by debt. */
  borrowers: z.array(pmAccountRowSchema),
  /** Accounts that supply a lent reserve, by what they supply. */
  suppliers: z.array(pmAccountRowSchema),
  pageSize: count,
});
export type PmAccounts = z.infer<typeof pmAccountsSchema>;

/**
 * `stress`: how far the price of HYPE must fall before each borrower found passes its liquidation line. An ESTIMATE from
 * the documentation's formula on the balances the scan holds: the perpetuals equity repays the debt first, the HYPE
 * positions gain or lose with the fall, every other price and position stays as read, and the maintenance margin is the
 * one read. What the scan does not read is not in it: idle spot balances and HIP-3 positions.
 */
export const pmStressSchema = z.object({
  /** The token whose price falls, and its oracle price at the read (a fall of 0). */
  token: z.string(),
  oraclePx: z.number(),
  /** An account is past its line when its estimated ratio is above this (the documentation). */
  line: z.number(),
  /** The deepest fall followed, as a fraction of the price. */
  maxFall: z.number(),
  /** The borrowers the estimate covers, their debt, and that debt over everything borrowed. */
  borrowers: count,
  debtUsd: z.number(),
  coverage: nullableNumber,
  /** The borrowers that pass their line within `maxFall`, the first to pass first. `fall`: the smallest one that does it, 0 when already past. */
  crossings: z.array(z.object({ address: z.string(), debtUsd: z.number(), fall: z.number() })),
});
export type PmStress = z.infer<typeof pmStressSchema>;

/** When each input was read: the reserves, the oldest account, the oldest margin ratio, the caps' page. */
export const pmAsOfSchema = z.object({ reservesAt: count.nullable(), accountsAt: count.nullable(), ratiosAt: count.nullable(), capsReadAt: count });
export type PmAsOf = z.infer<typeof pmAsOfSchema>;

export const pmOverviewSchema = z.object({
  asOf: pmAsOfSchema,
  glance: blockSchema(pmGlanceSchema),
  reserves: blockSchema(pmReservesSchema),
  accounts: blockSchema(pmAccountsSchema),
  stress: blockSchema(pmStressSchema),
  /** The borrow liquidations: not stored by the back yet, so always unavailable with `PM_LIQUIDATIONS_NOT_STORED`. */
  liquidations: blockSchema(z.never()),
});
export type PmOverview = z.infer<typeof pmOverviewSchema>;

/** What `GET /portfolio-margin/accounts` answers: one page of one view. */
export const pmAccountsPageSchema = z.object({
  asOf: pmAsOfSchema,
  list: blockSchema(
    z.object({
      view: z.enum(['borrowers', 'suppliers']),
      page: count,
      pageSize: count,
      total: count,
      rows: z.array(pmAccountRowSchema),
    })
  ),
});
export type PmAccountsPage = z.infer<typeof pmAccountsPageSchema>;
