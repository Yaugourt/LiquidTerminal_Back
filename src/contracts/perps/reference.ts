import { z } from 'zod';

/**
 * What the two reference loops keep in Redis (`constants/perps.cache.ts`):
 * the open interest caps with the markets at their cap, and the category of
 * every HIP-3 market. The loops write these shapes and the reader parses them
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
  /** Every HIP-3 DEX `perpDexs` lists: its full name and the cap of each of its markets in dollars. A DEX with no cap yet has an empty map. */
  dexes: z.record(z.string(), z.object({ fullName: z.string(), caps: z.record(z.string(), z.number()) })),
  /** Markets at their cap, by DEX (`native` for the main one), each list with its own read time. */
  atCap: z.record(z.string(), z.object({ readAt, markets: z.array(z.string()) })),
  /** Who answered the reads this copy is made of. */
  sources: z.array(referenceSourceSchema),
});
export type CapsCopy = z.infer<typeof capsCopySchema>;

/** The categories copy: one lower-case key per HIP-3 market. */
export const categoriesCopySchema = z.object({
  readAt,
  categories: z.record(z.string(), z.string()),
});
export type CategoriesCopy = z.infer<typeof categoriesCopySchema>;
