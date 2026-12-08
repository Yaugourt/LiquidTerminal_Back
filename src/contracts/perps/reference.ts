import { z } from 'zod';

/**
 * What the reference loops keep in Redis (`constants/perps.cache.ts`):
 * the open interest caps with the markets at their cap, the ceilings of the
 * HIP-3 DEXes, and the category of every HIP-3 market. The loops write these shapes and the reader parses them
 * back, so a copy from another version is ignored rather than trusted.
 */

const readAt = z.number().int();

/** Where a copy was read: the data indexer's `/info` relay, or Hyperliquid directly. */
export const referenceSourceSchema = z.enum(['hypedexer', 'hyperliquid']);
export type ReferenceSource = z.infer<typeof referenceSourceSchema>;

/**
 * The caps copy: `perpDexs` (one call for every DEX) and, per DEX, the list of
 * markets at their cap. Each at-cap list keeps the time of its own read: when
 * one read fails the others are renewed and that one keeps its older list.
 */
export const capsCopySchema = z.object({
  /** When the `perpDexs` answer was read, epoch ms. */
  capsReadAt: readAt,
  /**
   * Every HIP-3 DEX `perpDexs` lists: its full name and the cap of each of its markets in dollars. A DEX with no cap
   * yet has an empty map. The rest was added for the HIP-3 section and is optional on purpose: a copy written before
   * it (Redis keeps one for an hour) still parses, and a field the answer did not carry stays absent (never a guess).
   */
  dexes: z.record(
    z.string(),
    z.object({
      fullName: z.string(),
      caps: z.record(z.string(), z.number()),
      /** The address that deployed the DEX, as written (a public chain address, kept whole). */
      deployer: z.string().nullable().optional(),
      /** The address that sets the oracle prices; null when nobody was named. */
      oracleUpdater: z.string().nullable().optional(),
      /** The address the deployer's share of the fees goes to; null when nobody was named. */
      feeRecipient: z.string().nullable().optional(),
      /** What each sub-deployer address may do: one entry per permission, in the order Hyperliquid gives them. */
      subDeployers: z.array(z.object({ permission: z.string(), addresses: z.array(z.string()) })).optional(),
      /** The funding multiplier of each market that has one (0 to 10). */
      fundingMultipliers: z.record(z.string(), z.number()).optional(),
      /** The funding interest rate of each market that has its own (a rate per funding period, signed). */
      fundingInterestRates: z.record(z.string(), z.number()).optional(),
      /** The funding clamp of each market that has its own. */
      fundingClamps: z.record(z.string(), z.number()).optional(),
    })
  ),
  /** Markets at their cap, by DEX (`native` for the main one), each list with its own read time. */
  atCap: z.record(z.string(), z.object({ readAt, markets: z.array(z.string()) })),
  /** Who answered the reads this copy is made of. */
  sources: z.array(referenceSourceSchema),
});
export type CapsCopy = z.infer<typeof capsCopySchema>;

/**
 * The ceilings of the HIP-3 DEXes (`perpDexLimits`, one call per DEX), in dollars. Each DEX keeps the time of its own
 * read: when one read fails the others are renewed and that one keeps its older entry.
 */
export const limitsCopySchema = z.object({
  /** When the pass that wrote this copy ended, epoch ms: its age says whether another pass is due. */
  limitsReadAt: readAt,
  /** The DEX the pass wanted (those that have caps) and has no entry for, because their read failed and no earlier one exists. */
  missing: z.array(z.string()),
  dexes: z.record(
    z.string(),
    z.object({
      readAt,
      /** The cap on the open interest of the whole DEX, dollars. */
      totalOiCapUsd: z.number(),
      /** The most one transfer into the DEX may carry, dollars. Null when the answer has none. */
      maxTransferUsd: z.number().nullable(),
      /** The caps of its markets added up (a DEX can allow more per market than in all: the DEX cap binds first). */
      capSumUsd: z.number(),
      /** Markets of the DEX that have a cap of their own. */
      marketsWithCap: z.number().int(),
      /**
       * `oiSzCapPerPerp`, the cap on the size of one market's open interest, as Hyperliquid writes it. Its unit is not
       * settled (20 billion on one DEX against a documented 1 billion), so it is passed through, never converted.
       * Optional: a copy from before it parses, and an answer without it leaves it absent.
       */
      szCapPerPerp: z.number().optional(),
    })
  ),
  sources: z.array(referenceSourceSchema),
});
export type LimitsCopy = z.infer<typeof limitsCopySchema>;

/** The categories copy: one lower-case key per HIP-3 market. */
export const categoriesCopySchema = z.object({
  readAt,
  categories: z.record(z.string(), z.string()),
});
export type CategoriesCopy = z.infer<typeof categoriesCopySchema>;
