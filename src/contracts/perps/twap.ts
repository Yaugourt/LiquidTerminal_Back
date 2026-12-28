import { z } from 'zod';

/**
 * TWAP figures of the Overview: the cell of the ribbon and the order flow
 * panel, built from the shared TWAP source (the data indexer's TWAP list, the
 * last 24 hours of TWAPs and the ones still running).
 *
 * Perpetual markets only: spot pairs ("@107", "PURR/USDC") and HIP-4 outcomes
 * ("#5") are left out, so the counts are lower than the indexer's own totals.
 * The view keeps the spot pairs apart (`spot`), for the Spot Order flow tab;
 * no perpetual figure reads that part.
 * Dollars are executed notional. Fractions for shares. Times are epoch ms.
 *
 * Statuses of the indexer are free text and are grouped: `activated` is
 * running, `waitingForTrigger` is waiting, `finished`, `terminated` (and
 * `stopped`, `canceled`) is stopped, a status starting with `error` is error;
 * anything else is `other`, counted and named in `otherStatuses`. An error that
 * executed nothing (an order refused at its start, "Insufficient margin" for
 * one) is `refused`: it never traded, so it is counted apart and is in neither
 * `started` nor the error share.
 */

const count = z.number().int();

/** A group of TWAPs: how many, and the dollars they executed. */
export const twapGroupSchema = z.object({ n: count, usd: z.number() });
export type TwapGroup = z.infer<typeof twapGroupSchema>;

export const twapByStatusSchema = z.object({
  running: twapGroupSchema,
  waiting: twapGroupSchema,
  finished: twapGroupSchema,
  stopped: twapGroupSchema,
  error: twapGroupSchema,
  other: twapGroupSchema,
  /** Ended in error with nothing executed: refused at its start. Zero on a copy written before this group existed. */
  refused: twapGroupSchema.default({ n: 0, usd: 0 }),
});
export type TwapByStatus = z.infer<typeof twapByStatusSchema>;

/**
 * How much of the window the rows cover. The source reads at most
 * `rowCap` rows (12 pages of 500) of the last 24 hours, newest first: on a
 * day with more TWAPs than that, `complete` is false and the figures cover
 * only the newest `hours` of the window.
 */
export const twapCoverageSchema = z.object({
  complete: z.boolean(),
  /** The start of the covered window: 24 hours before `readAt` when complete, the start of the oldest row read when not. */
  fromMs: z.number().int(),
  /** Hours the rows cover, 24 at most. */
  hours: z.number(),
  /** TWAPs read for the window (all coins, spot included: what the source holds). */
  rowsRead: count,
  /** The most the source reads of the window. */
  rowCap: count,
});
export type TwapCoverage = z.infer<typeof twapCoverageSchema>;

/**
 * One running TWAP as the view keeps it: the order's own fields, what the Order flow tab needs to rank and
 * value it once the live amounts and the mid are known. `sz` is in the base asset, times are epoch ms.
 */
export const twapOrderSchema = z.object({
  twapId: count,
  coin: z.string(),
  /** A perpetual market (native or HIP-3); false for a spot pair. HIP-4 outcomes are not kept. */
  isPerp: z.boolean(),
  /** `B` is a buy, `A` a sell. */
  side: z.enum(['B', 'A']),
  sz: z.number(),
  minutes: z.number(),
  startMs: z.number().int(),
  user: z.string(),
});
export type TwapOrder = z.infer<typeof twapOrderSchema>;

/** The status groups of a TWAP, in the order they are listed. */
export const twapStatusGroupSchema = z.enum(['running', 'waiting', 'finished', 'stopped', 'error', 'other']);
export type TwapStatusGroup = z.infer<typeof twapStatusGroupSchema>;

/**
 * What one spot pair's TWAPs of one status add up to: how many, their ordered size and executed size (both in the base
 * token), the notional executed (in the pair's QUOTE token, not dollars), their lengths added up in minutes, and the
 * wallets, lowercase and sorted, so that wallets of several pairs can be counted once.
 */
export const twapSpotStatusSchema = z.object({
  status: twapStatusGroupSchema,
  n: count,
  sz: z.number(),
  executedSz: z.number(),
  executedQuote: z.number(),
  minutes: z.number(),
  users: z.array(z.string()),
});
export type TwapSpotStatus = z.infer<typeof twapSpotStatusSchema>;

/** One spot pair of the window, by status, with the reasons its orders in error carry (null: the status gives none). */
export const twapSpotPairSchema = z.object({
  coin: z.string(),
  statuses: z.array(twapSpotStatusSchema),
  errorReasons: z.array(z.object({ reason: z.string().nullable(), n: count })),
});
export type TwapSpotPair = z.infer<typeof twapSpotPairSchema>;

/** One spot TWAP of the window that ended in error. `reason` is what follows "error:" in the source's status. */
export const twapSpotErrorSchema = twapOrderSchema.omit({ isPerp: true }).extend({
  executedSz: z.number(),
  executedQuote: z.number(),
  reason: z.string().nullable(),
});
export type TwapSpotError = z.infer<typeof twapSpotErrorSchema>;

/**
 * What the view keeps of the spot TWAPs, which every perpetual figure leaves out: the TWAPs started in the covered
 * window (`coverage`) tallied per pair, the newest of each pair that ended in error, and the running spot orders that
 * the cap of `orders` left out (so that `orders` and `olderOrders` together hold every running spot order read).
 */
export const twapSpotSchema = z.object({
  pairs: z.array(twapSpotPairSchema),
  /** Newest first. */
  errors: z.array(twapSpotErrorSchema),
  olderOrders: z.array(twapOrderSchema),
});
export type TwapSpot = z.infer<typeof twapSpotSchema>;

/**
 * One perpetual market's TWAPs, tallied the way the whole view is (same window, same status groups): what the
 * market page reads. A market with no TWAP in the window and none running is not listed.
 */
export const twapMarketTallySchema = z.object({
  /** The market id as the source spells it (`BTC`, `xyz:SOXL`). */
  id: z.string(),
  /** TWAPs of this market started in the covered window, by status. */
  byStatus: twapByStatusSchema,
  /** Running now, counting the ones that started before the window (the source reads up to 170 hours back). */
  running: count,
  /** Finished and stopped TWAPs of the window: their orders, distinct wallets and the dollars they bought and sold. */
  orders: count,
  users: count,
  boughtUsd: z.number(),
  soldUsd: z.number(),
});
export type TwapMarketTally = z.infer<typeof twapMarketTallySchema>;

/**
 * What the scheduler keeps (and the blocks are made of). Everything is worked
 * out from the source's rows at one moment, `readAt`.
 */
export const twapViewSchema = z.object({
  /** When the source was read: the oldest of its two queries. */
  readAt: z.number().int(),
  coverage: twapCoverageSchema,
  /** TWAPs started in the covered window, by status. */
  byStatus: twapByStatusSchema,
  /** TWAPs running now (a running TWAP may have started before the window: the source reads up to 170 hours back). */
  running: count,
  /** False when even the list of running TWAPs hit the row cap. */
  runningComplete: z.boolean(),
  /**
   * The running TWAPs themselves, perpetual and spot, newest first, at most 1,500: what the Order flow tab ranks and
   * values. A copy written before this field existed has none (an empty list).
   */
  orders: z.array(twapOrderSchema).default([]),
  /** False when the source holds more running TWAPs than `orders` keeps. */
  ordersComplete: z.boolean().default(true),
  /** Finished and stopped TWAPs of the window: the order flow. */
  flow: z.object({
    orders: count,
    users: count,
    markets: count,
    boughtUsd: z.number(),
    soldUsd: z.number(),
    /** Per market, largest absolute net first, at most 10. */
    top: z.array(z.object({ id: z.string(), boughtUsd: z.number(), soldUsd: z.number(), netUsd: z.number(), orders: count })),
  }),
  /** Statuses that fell in `other`, at most 10 distinct. */
  otherStatuses: z.array(z.string()),
  /**
   * The same tally for each perpetual market that has a TWAP in the window or running now, by id. Null on a copy
   * written before this field existed (the copy is kept up to 6 hours), which is not "no market has a TWAP".
   */
  markets: z.array(twapMarketTallySchema).nullable().default(null),
  /** The spot TWAPs (`twapSpotSchema`). Null on a copy written before this field existed, which is not "no spot TWAP". */
  spot: twapSpotSchema.nullable().default(null),
});
export type TwapView = z.infer<typeof twapViewSchema>;

/** The ribbon's cell (O1): TWAPs of the last 24 hours. Null in the ribbon when there is no view. */
export const twapCellSchema = z.object({
  /** TWAPs started in the covered window, the refused ones left out. */
  started: count,
  /** TWAPs refused at their start in the covered window (an error with nothing executed). */
  refused: count,
  /** Dollars those TWAPs executed. */
  executedUsd: z.number(),
  /** Running now. */
  running: count,
  /** Waiting for their trigger. */
  waiting: count,
  /** TWAPs that ended in error, and their share of `started` (fraction, null when none started). */
  errors: z.object({ n: count, share: z.number().nullable() }),
  /** Hours the figures cover: 24 unless the source was cut. */
  hours: z.number(),
  complete: z.boolean(),
});
export type TwapCell = z.infer<typeof twapCellSchema>;

/** O9. */
export const twapFlowBlockSchema = z.object({
  coverage: twapCoverageSchema,
  /** Every TWAP started in the window, by status; the shares are `n` over the sum of the groups. */
  byStatus: twapByStatusSchema,
  /** Total TWAPs started in the covered window (the refused ones left out), and the dollars executed. */
  started: count,
  /** TWAPs refused at their start, counted apart. */
  refused: count,
  executedUsd: z.number(),
  running: count,
  orders: count,
  users: count,
  markets: count,
  boughtUsd: z.number(),
  soldUsd: z.number(),
  netUsd: z.number(),
  top: z.array(z.object({ id: z.string(), boughtUsd: z.number(), soldUsd: z.number(), netUsd: z.number(), orders: count })),
  otherStatuses: z.array(z.string()),
});
export type TwapFlowBlock = z.infer<typeof twapFlowBlockSchema>;
