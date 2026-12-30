import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { referenceSourceSchema } from '../perps/reference';
import { hip3RegistrationsByMonthSchema, registrationCauseGroupSchema, registrationCauseSchema, registrationWindowSchema } from './registrations';

/**
 * Contract of the HIP-3 deploy auction: the one Dutch auction all deployers share to buy the gas of a new market
 * (a price in HYPE that falls in a straight line from a start price to a floor of 500 HYPE over 31 hours, then a
 * new slot begins). The Zod schemas are the source of truth, the types are inferred from them.
 *
 * Units: HYPE amounts are HYPE, times are epoch milliseconds (Hyperliquid gives seconds, the data indexer a
 * string without a zone, both are converted once at the parser), durations are seconds. Absence is `null`, never 0:
 * an expired slot has no cleared price, a slot read with no `currentGas` has no source price to compare.
 */

/** The state Hyperliquid's `perpDeployAuctionStatus` gives, the amounts as numbers. */
export const auctionStateSchema = z.object({
  /** Start of the slot, epoch seconds as Hyperliquid gives it. */
  startTimeSeconds: z.number().int().positive(),
  durationSeconds: z.number().int().positive(),
  startGasHype: z.number().positive(),
  /** The price Hyperliquid itself computed when it answered; null when it gave none. */
  currentGasHype: z.number().nullable(),
  /** Null while the slot is open (the documented example); what it holds afterwards has never been recorded. */
  endGasHype: z.number().nullable(),
});
export type AuctionState = z.infer<typeof auctionStateSchema>;

/** How a past slot ended: `closed` (a deployer took it) or `expired` (nobody did). */
export const auctionOutcomeSchema = z.enum(['closed', 'expired']);
export type AuctionOutcome = z.infer<typeof auctionOutcomeSchema>;

/** One past slot of the data indexer's history, parsed. */
export const auctionHistoryRowSchema = z.object({
  startedAt: z.number().int(),
  endedAt: z.number().int(),
  durationS: z.number().int().positive(),
  startPriceHype: z.number().positive(),
  status: auctionOutcomeSchema,
  /** Only for a closed slot: an expired one has no price, whatever the source writes in its own field. */
  clearedPriceHype: z.number().positive().nullable(),
  /** Whole, lower case; null when the source gives none (11 of the 16 closed slots of 2026-12-07). Never guessed, never paired with a registration. */
  winner: z.string().nullable(),
  /** The market the auction bought, as the source writes it (`para:VAR`); null when it gives none. */
  market: z.string().nullable(),
});
export type AuctionHistoryRow = z.infer<typeof auctionHistoryRowSchema>;

/** The history as the loop keeps it: the newest slots first, and what could not be made of the answer. */
export const auctionHistoryCopySchema = z.object({
  /** When the data indexer was asked, epoch ms. */
  readAt: z.number().int(),
  /** The start (epoch seconds) of the slot Hyperliquid reported when this was read: a different one now means a slot began since. */
  forSlotStart: z.number().int(),
  /** Reads made since that slot began only because the slot just ended was not in the answer yet. */
  catchUps: z.number().int().nonnegative(),
  feedRows: z.number().int().nonnegative(),
  /** Rows in a shape this version cannot read: counted, never shown, never guessed. */
  unreadRows: z.number().int().nonnegative(),
  rows: z.array(auctionHistoryRowSchema),
});
export type AuctionHistoryCopy = z.infer<typeof auctionHistoryCopySchema>;

/** What the loop keeps in Redis (`hip3:auction:v1`): the last read of the state, and the history read with it. */
export const auctionCopySchema = z.object({
  /**
   * The moment the state is for, epoch ms: when Hyperliquid's answer arrived, or, for an answer of the data indexer's relay
   * (which may be up to about a second old and carries no time), when the request was sent, so the rule's price and the
   * guard compare at the moment the figure is for as far as the answer allows.
   */
  readAt: z.number().int(),
  /** Who answered: written only for the data indexer's relay (`hypedexer`); absent is Hyperliquid's own answer (copies written before the relay). */
  source: referenceSourceSchema.optional(),
  state: auctionStateSchema,
  history: auctionHistoryCopySchema.nullable(),
});
export type AuctionCopy = z.infer<typeof auctionCopySchema>;

/** The slot Hyperliquid reports, in the contract's units. The floor is the rule's, never read from the data indexer (its `floor_price_hype` is 0 on every row). */
export const auctionSlotSchema = z.object({
  startsAt: z.number().int(),
  endsAt: z.number().int(),
  durationS: z.number().int(),
  startGasHype: z.number(),
  floorHype: z.number(),
});
export type AuctionSlot = z.infer<typeof auctionSlotSchema>;

/**
 * Where the slot stands.
 * - `open`: it is running and nothing says otherwise.
 * - `closed` / `expired`: the data indexer's history has a row for this very slot.
 * - `ended_unknown`: the slot is over (the clock passed its end, or Hyperliquid set `endGas`) and the history does
 *   not have its row yet: whether a deployer took it is not known, and nothing is guessed.
 */
export const auctionStatusSchema = z.enum(['open', 'closed', 'expired', 'ended_unknown']);
export type AuctionStatus = z.infer<typeof auctionStatusSchema>;

/** The latest slot that found a taker. */
export const auctionLastClearedSchema = z.object({ priceHype: z.number(), endedAt: z.number().int() });
export type AuctionLastCleared = z.infer<typeof auctionLastClearedSchema>;

/**
 * The `current` block of `GET /hip3/auctions` and the `auction` block of `GET /hip3/overview`: the slot Hyperliquid
 * reported at the block's `readAt`. The price is the rule applied at that read (so an answer does not move between
 * two reads); the four numbers of `slot` let the page tick it. When `formulaGapHype` is flagged the page must not
 * tick: the price given is Hyperliquid's own.
 */
export const auctionCurrentSchema = z.object({
  slot: auctionSlotSchema,
  status: auctionStatusSchema,
  /** Null when Hyperliquid reports the slot over (`endGas` set, or a read made after its end): no price is given then. */
  priceAtReadHype: z.number().nullable(),
  /** Hyperliquid's own `currentGas` of the same read, and the rule's price minus it (null when it gave none). */
  hlCurrentGasHype: z.number().nullable(),
  formulaGapHype: z.number().nullable(),
  /** `endGas` exactly as read, never worked from. */
  endGasHype: z.number().nullable(),
  /** Seconds from the read to the slot's end, 0 once past it. */
  timeLeftAtReadS: z.number().int().nonnegative(),
  /** What the slot cleared at, from the history's row for this very slot: null unless it is `closed`. */
  cleared: z.object({ priceHype: z.number(), takenAfterS: z.number().int().nullable(), takenAfterEstimated: z.literal(true) }).nullable(),
  next: z.object({
    /** The slot that follows begins when this one ends: the recorded spacing is exactly the duration (19 of 19 slots). */
    startsAt: z.number().int(),
    /** What the next slot starts at if a deployer takes this one at the price of the read (twice the price), null when there is no price. */
    startIfTakenAtReadHype: z.number().nullable(),
    /** What it starts at when this one expires: the floor. */
    startIfExpiredHype: z.number(),
    /** The rule applied to this slot's recorded outcome (twice the cleared price, or the floor); null while the outcome is not recorded. */
    startHype: z.number().nullable(),
  }),
  /** The latest slot that found a taker; null without the history. */
  lastCleared: auctionLastClearedSchema.nullable(),
});
export type AuctionCurrent = z.infer<typeof auctionCurrentSchema>;

/** One past slot of the answer: the parsed row and the time a taker came, worked out from the price. */
export const auctionPastRowSchema = auctionHistoryRowSchema.extend({
  /** (start price - cleared price) / (start price - floor) x duration: valid only if the price falls in a straight line, hence the flag. Null for an expired slot and for one that starts at the floor. */
  takenAfterS: z.number().int().nullable(),
  takenAfterEstimated: z.literal(true),
});
export type AuctionPastRow = z.infer<typeof auctionPastRowSchema>;

/** Figures over the closed slots among the returned rows. */
export const auctionHistoryStatsSchema = z.object({
  closed: z.number().int(),
  expired: z.number().int(),
  medianClearedHype: z.number().nullable(),
  highestCleared: auctionLastClearedSchema.nullable(),
  /** Median of `takenAfterS` over the rows that have one. */
  medianTakenAfterS: z.number().int().nullable(),
});
export type AuctionHistoryStats = z.infer<typeof auctionHistoryStatsSchema>;

export const auctionHistoryDataSchema = z.object({
  /** The newest slots first, at most as many as the `history` parameter asked. */
  rows: z.array(auctionPastRowSchema),
  stats: auctionHistoryStatsSchema,
  /** Rows of the source this version could not read, over the whole copy. */
  unreadRows: z.number().int(),
});
export type AuctionHistoryData = z.infer<typeof auctionHistoryDataSchema>;

/** The five cells of the ribbon: the price and the clock, what the last slots cleared at, the registrations of 30 days. */
export const auctionRibbonSchema = z.object({
  slot: auctionSlotSchema.nullable(),
  priceAtReadHype: z.number().nullable(),
  timeLeftAtReadS: z.number().int().nullable(),
  lastCleared: auctionLastClearedSchema.nullable(),
  /** Over the rows of the `history` parameter. */
  medianClearedHype: z.number().nullable(),
  closed: z.number().int().nullable(),
  expired: z.number().int().nullable(),
  /** The last 30 days, ending at the digest's read time. */
  registered30d: z.number().int().nullable(),
  failed30d: z.number().int().nullable(),
});
export type AuctionRibbon = z.infer<typeof auctionRibbonSchema>;

/** The window of a registrations block: its bounds, null for `all`. */
const windowOfSchema = z.object({ window: registrationWindowSchema, startsAt: z.number().int().nullable(), endsAt: z.number().int().nullable() });

/** Registrations by DEX: the successful ones in the window. A registered market whose name does not carry its DEX is counted under `dex: null`. */
export const registrationsByDexSchema = windowOfSchema.extend({
  total: z.number().int(),
  rows: z.array(z.object({ dex: z.string().nullable(), registered: z.number().int(), share: z.number() })),
});
export type RegistrationsByDex = z.infer<typeof registrationsByDexSchema>;

/** The failed attempts in the window, by cause (only causes that occur, most frequent first) and by group. */
export const registrationCausesSchema = windowOfSchema.extend({
  failed: z.number().int(),
  causes: z.array(z.object({ cause: registrationCauseSchema, group: registrationCauseGroupSchema, count: z.number().int(), share: z.number() })),
  groups: z.array(z.object({ group: registrationCauseGroupSchema, count: z.number().int(), share: z.number() })),
});
export type RegistrationCauses = z.infer<typeof registrationCausesSchema>;

export const auctionsHistorySizeSchema = z.union([z.literal(20), z.literal(50), z.literal(100)]);
export type AuctionsHistorySize = z.infer<typeof auctionsHistorySizeSchema>;

/**
 * What `GET /hip3/auctions` answers inside `{ success: true, data }`. Every block has the envelope of the
 * Perpetuals blocks (`status`, `readAt`, `source`, `reasons`, `data` null exactly when `unavailable`).
 */
export const hip3AuctionsSchema = z.object({
  /** When the answer was built, epoch ms. */
  updatedAt: z.number().int(),
  query: z.object({ window: registrationWindowSchema, history: auctionsHistorySizeSchema }),
  ribbon: blockSchema(auctionRibbonSchema),
  current: blockSchema(auctionCurrentSchema),
  history: blockSchema(auctionHistoryDataSchema),
  byDex: blockSchema(registrationsByDexSchema),
  causes: blockSchema(registrationCausesSchema),
  /** Every attempt kept, month by month: the window of the query does not apply. */
  registrationsByMonth: blockSchema(hip3RegistrationsByMonthSchema),
});
export type Hip3Auctions = z.infer<typeof hip3AuctionsSchema>;
