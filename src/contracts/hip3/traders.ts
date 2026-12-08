import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /hip3/dexs/:dex/traders` answers inside the standard `{ success: true, data }` envelope: the top traders of
 * one HIP-3 DEX, as the data indexer ranks them (`/hip3/leaderboard?dex_id=`, by volume). The Zod schemas are the
 * source of truth, the types are inferred from them. The envelope of the block (`status`, `readAt`, `source`,
 * `reasons`, `data`) is that of the Perpetuals Overview: `data` is null exactly when `status` is `unavailable`.
 *
 * What the figures are, from two readings of the provider 2026-12-08 and the recording of 2026-12-07:
 * - the ranking is over a ROLLING window whose length the provider does not publish, NOT over all time. The same
 *   traders of `xyz`, read 33 hours apart, had LESS volume and fewer trades in the later reading (the top trader: 4.84
 *   billion dollars and 2,657,631 trades, then 4.57 billion and 2,516,002), which no running total can do. The answer
 *   says `window: "rolling"` and never a number of days; a page must not call it "all time";
 * - the rows come in the provider's order, which is by volume (both readings are in decreasing volume);
 * - `rank` is the row's position in the provider's answer, 1-based; a row this version cannot read leaves a hole in
 *   the ranks, it never shifts the rows after it (`unreadRows` counts them);
 * - `feesUsd` is signed: a trader who earned more in rebates than he paid has a negative figure (one row of the `xyz`
 *   reading is -110.2);
 * - `realizedPnlUsd` is the provider's realized result over the same window, signed, in dollars, as it gives it
 *   (floating-point noise such as -3e-10 is not rounded away);
 * - the zero address (`0x0000...0000`) appears as a row on several DEX (the first row of `mkts`). It is kept as the
 *   source gives it and flagged `zeroAddress: true`: it is not a wallet, so a page must not link it to a wallet page. It
 *   is never dropped, because dropping it would move every rank after it and hide volume the provider counts.
 *
 * Units: dollars for money, a count for trades, epoch milliseconds for times. Addresses are public chain addresses,
 * lower-cased. Absence is `null`, never 0.
 */

/** The window of the figures. One word, because the provider does not say how long it is (see above). */
export const HIP3_TRADERS_WINDOW = 'rolling' as const;

const count = z.number().int().nonnegative();

/** One trader of the ranking. */
export const hip3TraderRowSchema = z.object({
  /** Position in the provider's answer, 1-based (a hole when a row before it could not be read). */
  rank: z.number().int().min(1),
  /** Lower-cased, 42 characters; the zero address is kept as given. */
  address: z.string(),
  /** True for `0x0000000000000000000000000000000000000000`: not a wallet, no link to a wallet page. */
  zeroAddress: z.boolean(),
  volumeUsd: z.number(),
  /** Signed: negative when rebates exceeded fees. */
  feesUsd: z.number(),
  trades: count,
  realizedPnlUsd: z.number(),
});
export type Hip3TraderRow = z.infer<typeof hip3TraderRowSchema>;

/** What a scheduler view holds: the rows this version could read, and how many of the provider's it could not. Nothing worked out from the market snapshot. */
export const hip3TradersViewSchema = z.object({
  /** The registry's code of the DEX the ranking was asked for. */
  dex: z.string(),
  rows: z.array(hip3TraderRowSchema),
  unreadRows: count,
});
export type Hip3TradersView = z.infer<typeof hip3TradersViewSchema>;

/** The data of the `traders` block. `rows` is empty, with the reason `HIP3_TRADERS_NONE`, when the provider ranks nobody on the DEX. */
export const hip3TradersDataSchema = z.object({
  window: z.literal(HIP3_TRADERS_WINDOW),
  rows: z.array(hip3TraderRowSchema),
  unreadRows: count,
});
export type Hip3TradersData = z.infer<typeof hip3TradersDataSchema>;

/** What the route answers: the DEX in the spelling of the registry, whether it trades, and the block. */
export const hip3TradersSchema = z.object({
  /** When the view the answer is made from was computed, epoch ms; null when there is none (switched off). */
  updatedAt: z.number().int().nullable(),
  dex: z.string(),
  /** Null when the market snapshot cannot say. A halted DEX still has a ranking (its recorded one lists its past traders). */
  status: z.enum(['active', 'halted']).nullable(),
  traders: blockSchema(hip3TradersDataSchema),
});
export type Hip3Traders = z.infer<typeof hip3TradersSchema>;
