import { isIP } from 'net';
import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /priority-fees/overview` answers inside the standard `{ success: true, data }` envelope: the figures of the
 * Priority fees Overview, one block per panel. The envelope of a block (`status`, `readAt`, `source`, `reasons`, `data`)
 * is the one of the Perpetuals Overview (`contracts/perps/overview.ts`): `readAt` is when the oldest input of the block
 * was read upstream, `data` is null exactly when `status` is `unavailable`, absence is `null`, a true 0 stays 0.
 *
 * Two mechanisms are kept apart and never added (the rule of the section):
 * - the ORDER priority: a fee in HYPE paid on a fill, counted from the fills that paid one (`window24h`, `window7d`,
 *   `hourly`, `daily`, `payers*`, `fills`);
 * - the GOSSIP priority: three auctions of 180 seconds for the right to receive the network's data earlier, won by the
 *   IP of a node (`gossipLive`, `gossipCycles`).
 *
 * Amounts are HYPE. A dollar figure is never served: the answer gives the HYPE price of the read (`hypeUsd`) and the
 * close of each UTC day (`closeUsd`), and the page writes the estimate with "est.". The IP of a node is never served whole: a
 * winner has a masked address to show and a key to tell it from another one (`priorityFees.winner.ts`). Times are epoch
 * milliseconds, days are `YYYY-MM-DD` (UTC).
 */

const count = z.number().int().nonnegative();
const time = z.number().int();
const nullableNumber = z.number().nullable();
/** An IP with its last number hidden (`192.0.2.x`), or its last half for IPv6 (`2001:db8:0:1:x`). A whole address is refused. */
const maskedIp = z.string().min(1).refine((text) => isIP(text) === 0, 'a whole IP address');
/** One per address, opaque: two winners with the same masked address have two keys. Stable while the server keeps its secret. */
const winnerKey = z.string().regex(/^[0-9a-f]{16}$/);

/** The totals of a rolling window that ends at the read. */
export const pfWindowSchema = z.object({
  window: z.enum(['24h', '7d']),
  /** The span the rollup covers, as the data indexer gives it. */
  from: time,
  to: time,
  /** HYPE paid as order priority by the fills of the window. */
  hype: z.number(),
  /** Fills that paid an order priority fee. */
  fills: count,
  /** Addresses that paid at least one. */
  payers: count,
  /** HYPE per fill that paid (the data indexer's mean); never shown without `largestFill`. */
  meanPerFill: nullableNumber,
  /** The largest fee of one fill, HYPE. */
  largestFill: nullableNumber,
  /** Every fill and every trader of the venue in the same window (another read, seconds apart); null when not read. */
  allFills: count.nullable(),
  allTraders: count.nullable(),
  /** The HYPE price of the read, dollars; null when not read. */
  hypeUsd: nullableNumber,
});
export type PfWindow = z.infer<typeof pfWindowSchema>;

/** One slice of the hourly series. A slice the upstream did not answer is merged into its neighbour, which is wider. */
export const pfSliceSchema = z.object({ start: time, end: time, hype: z.number(), fills: count });
export type PfSlice = z.infer<typeof pfSliceSchema>;

export const pfHourlySchema = z.object({
  /** Oldest first. */
  slices: z.array(pfSliceSchema),
  /** Slices asked (24) and answered: the difference are slices covered by a wider neighbour. */
  expected: count,
  answered: count,
  hypeUsd: nullableNumber,
});
export type PfHourly = z.infer<typeof pfHourlySchema>;

/** One UTC day of the order priority. */
export const pfDaySchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  hype: z.number(),
  /** The day is still running at the read: its total is not final. */
  partial: z.boolean(),
  /** The HYPE close of that UTC day (Hyperliquid daily candle, HYPE spot), dollars; null when not read. */
  closeUsd: nullableNumber,
  /** The range of the BTC perpetual that day, (high - low) / open, a fraction; null when not read. */
  btcRange: nullableNumber,
  /** Fills of the day that paid an order priority fee, and every fill of the venue that day; null when not read. */
  fills: count.nullable(),
  allFills: count.nullable(),
  /** Addresses that paid at least one that day; null when not read. Never added across days: the same address pays on many. */
  payers: count.nullable(),
});
export type PfDay = z.infer<typeof pfDaySchema>;

export const pfDailySchema = z.object({
  /** Oldest first, every day the data indexer serves. A calendar day it does not serve is absent: the page draws a gap. */
  days: z.array(pfDaySchema),
});
export type PfDaily = z.infer<typeof pfDailySchema>;

/** A payer: an address, never a name. */
export const pfPayerSchema = z.object({ address: z.string(), hype: z.number(), fills: count });
export type PfPayer = z.infer<typeof pfPayerSchema>;

export const pfPayersSchema = z.object({
  window: z.enum(['24h', '7d']),
  /** The addresses that paid most in the window, most first: `limit` of them at most, out of all the payers counted. */
  rows: z.array(pfPayerSchema),
  limit: count,
});
export type PfPayers = z.infer<typeof pfPayersSchema>;

/** A fill that paid an order priority fee. */
export const pfFillSchema = z.object({
  time,
  coin: z.string(),
  side: z.enum(['B', 'A']),
  dir: z.string().nullable(),
  px: z.number(),
  sz: z.number(),
  /** The value of the fill, USDC. */
  notional: z.number(),
  /** HYPE paid as priority by this fill. */
  hype: z.number(),
  liquidation: z.boolean(),
  user: z.string(),
  hash: z.string().nullable(),
});
export type PfFill = z.infer<typeof pfFillSchema>;

export const pfFillsSchema = z.object({ rows: z.array(pfFillSchema), hypeUsd: nullableNumber });
export type PfFills = z.infer<typeof pfFillsSchema>;

/** One gossip auction at the read. */
export const pfGossipSlotSchema = z.object({
  slot: count,
  start: time,
  durationSeconds: count,
  startPrice: z.number(),
  /** The price at the read: it falls during the auction, then stays the closing price once the slot is sold. */
  price: z.number(),
  /** The masked IP that won the previous auction of this slot, and its key; null when it had no winner. */
  previousWinner: maskedIp.nullable(),
  previousWinnerKey: winnerKey.nullable(),
});
export type PfGossipSlot = z.infer<typeof pfGossipSlotSchema>;

export const pfGossipLiveSchema = z.object({ slots: z.array(pfGossipSlotSchema), floor: z.number() });
export type PfGossipLive = z.infer<typeof pfGossipLiveSchema>;

/** An auction that is over. Its winner is the IP the next auction of the slot names; its price is the one of `costs`. */
export const pfCycleSchema = z.object({
  slot: count,
  start: time,
  /** What it was sold for, HYPE: stored by the source, or a tenth of the start of the next auction. Null when neither is known, or when nobody bought it. */
  price: nullableNumber,
  /** The masked IP and its key. Null when the next auction of the slot was not read (a gap) or names no winner. */
  winner: maskedIp.nullable(),
  winnerKey: winnerKey.nullable(),
});
export type PfCycle = z.infer<typeof pfCycleSchema>;

export const pfWinnerSchema = z.object({
  key: winnerKey,
  ip: maskedIp,
  /** Auctions won in the window (read: the next auction names the winner). */
  won: count,
  /** Of them, the ones with a known price, and the HYPE they burned. */
  priced: count,
  burned: z.number(),
  lastWin: time,
});
export type PfWinner = z.infer<typeof pfWinnerSchema>;

/**
 * How the price of an auction is known: `stored` by the source, or a tenth of the start of the `next` auction of its slot
 * (Hyperliquid docs: each auction resets to 10 times the previous winning price). Or why it is not: `unsold` (the next one
 * names no winner), `waiting` (the newest of its slot: the next one is not read yet), `unread` (a reading is missing).
 */
export const pfCostKnownSchema = z.enum(['stored', 'next', 'unsold', 'waiting', 'unread']);
export type PfCostKnown = z.infer<typeof pfCostKnownSchema>;

/** Every auction over in the window by slot, oldest first, in columns: a start, a price in HYPE (or null), how it is known. */
export const pfGossipCostsSchema = z.object({
  floor: z.number(),
  slots: z.array(z.object({ slot: count, starts: z.array(time), prices: z.array(nullableNumber), known: z.array(pfCostKnownSchema) })),
});
export type PfGossipCosts = z.infer<typeof pfGossipCostsSchema>;

export const pfGossipCyclesSchema = z.object({
  /** The starts of the first and the last auction over in the copy: the real window of every figure below. */
  from: time,
  to: time,
  /** Auctions over in the window, those whose burn is known (a price, or sold to nobody), those without. */
  auctions: count,
  priced: count,
  unpriced: count,
  /** HYPE burned by the priced auctions (each counted once). The unpriced ones add nothing: the total is a floor. */
  burned: z.number(),
  byDay: z.array(z.object({ day: z.string(), burned: z.number(), auctions: count, unpriced: count })),
  bySlot: z.array(z.object({ slot: count, auctions: count, unpriced: count, burned: z.number() })),
  /** The latest auctions over, newest first. */
  recent: z.array(pfCycleSchema),
  /** By whole IP, most auctions won first: two rows can show the same masked address, never the same key. */
  winners: z.array(pfWinnerSchema),
  /** What each auction cost, and how it is known. The totals above add the same prices. */
  costs: pfGossipCostsSchema,
});
export type PfGossipCycles = z.infer<typeof pfGossipCyclesSchema>;

export const priorityFeesOverviewSchema = z.object({
  window24h: blockSchema(pfWindowSchema),
  window7d: blockSchema(pfWindowSchema),
  hourly: blockSchema(pfHourlySchema),
  daily: blockSchema(pfDailySchema),
  payers24h: blockSchema(pfPayersSchema),
  payers7d: blockSchema(pfPayersSchema),
  fills: blockSchema(pfFillsSchema),
  gossipLive: blockSchema(pfGossipLiveSchema),
  gossipCycles: blockSchema(pfGossipCyclesSchema),
});
export type PriorityFeesOverview = z.infer<typeof priorityFeesOverviewSchema>;
