import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip4AsOfSchema, hip4CategorySchema, hip4CloseKeySchema } from './digest';
import { hip4PriceSchema } from './price';
import { hip4SettledRowSchema } from './settled';
import { HIP4_REASON } from './status';

/**
 * What `GET /hip4/market/:kind/:id` and `GET /hip4/market/:kind/:id/candles` answer inside the standard
 * `{ success: true, data }` envelope: the page of one market. The envelope of a block is that of the Overview.
 *
 * A market is a question or an outcome no question lists. A named outcome of a question is not one: asked for, it is
 * answered with its question, and `asked` differs from the market answered.
 *
 * Not here: the order book (the page subscribes to `l4book` on our own public `/ws` with the coin of a side) and the
 * latest trades (`GET /hip4/fills?market=`).
 *
 * Units are those of the section: a volume is in contracts, collateral is USDC locked (our method), a price is 0 to 1,
 * a share is a fraction, times are epoch milliseconds. Absence is `null` with a reason, never 0.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const nullableNumber = z.number().nullable();

export const hip4MarketRefSchema = z.object({ kind: z.enum(['question', 'outcome']), id: count });

/** The page's state, the rule of the section judged at the reading of the list: `settled` is a market that left the list and has a result. */
export const hip4MarketStateSchema = z.enum(['live', 'awaiting', 'settled']);
export type Hip4MarketState = z.infer<typeof hip4MarketStateSchema>;

/** The limit the rules give to settle or to decide. Never a closing time when it is `resolutionDeadline`. */
export const hip4DeadlineSchema = z.object({ at: time, key: z.enum(['resolutionDeadline', 'decisionDeadline']) });

/** The strip and the ribbon. */
export const hip4MarketHeadSchema = z.object({
  /** The market answered: the question of a named outcome asked for. */
  kind: z.enum(['question', 'outcome']),
  id: count,
  /** Verbatim, rendered from the market's template. Null only for a settled result that no source gives a title for. */
  title: z.string().nullable(),
  category: hip4CategorySchema.nullable(),
  deployer: z.object({
    /** The registry name, or `protocol`; null for a settled result nothing gives a deployer for. */
    name: z.string().nullable(),
    /** The deployer's address in Hyperliquid's registry; null with a `reason`. */
    address: z.string().nullable(),
    reason: z.string().nullable(),
  }),
  state: hip4MarketStateSchema,
  closesAt: time.nullable(),
  closesKey: hip4CloseKeySchema.nullable(),
  /** Null when the rules write none, and for a settled market (not kept). */
  deadline: hip4DeadlineSchema.nullable(),
  /** Named outcomes of a question, its fallback not counted; null for an isolated outcome and for a settled market. */
  namedOutcomes: count.nullable(),
  /** The market's contracts of the last 24 hours and its rank among the open markets by them (1 is the most). */
  contracts24h: nullableNumber,
  contractsRank: count.nullable(),
  /** USDC locked and the market's rank by it. */
  collateralUsdc: nullableNumber,
  collateralRank: count.nullable(),
  /** The open markets the ranks are among; null for a settled market. */
  marketsOpen: count.nullable(),
});
export type Hip4MarketHead = z.infer<typeof hip4MarketHeadSchema>;

/** The last trade of one side, as a price of that side. Its age is told by `at`. */
export const hip4SidePriceSchema = hip4PriceSchema.pick({ value: true, kind: true, at: true }).extend({
  /** True when the trade was on the other side of the outcome: the value is `1 - its price` (one book, mirrored). */
  complement: z.boolean(),
  reason: z.enum([HIP4_REASON.NO_TRADE_SEEN, HIP4_REASON.FILLS_FEED_OFF, HIP4_REASON.MARKET_CLOSED, HIP4_REASON.OUTCOME_SETTLED]).nullable(),
});
export type Hip4SidePrice = z.infer<typeof hip4SidePriceSchema>;

export const hip4MarketSideSchema = z.object({
  /** The coin of the side (`#<10 x outcome + side>`): the book and the candles are read with it. */
  coin: z.string(),
  /** The side's name as listed, its template filled; null when the list gives none that renders. */
  name: z.string().nullable(),
  price: hip4SidePriceSchema,
});
export type Hip4MarketSide = z.infer<typeof hip4MarketSideSchema>;

export const hip4MarketOutcomeSchema = z.object({
  outcomeId: count,
  /** Its name within its question; null when the outcome is the market. */
  name: z.string().nullable(),
  /** The residual outcome of a question ("Other"): made by the protocol, shown only when contracts were traded on it. */
  fallback: z.boolean(),
  /** A named outcome Hyperliquid says has settled while its question is still listed. */
  settled: z.boolean(),
  contracts24h: nullableNumber,
  /** Its contracts over the market's; null when either is unknown or the market traded none. */
  share: nullableNumber,
  /** Side 0 (the first, `Yes` of a named outcome) then side 1. */
  sides: z.tuple([hip4MarketSideSchema, hip4MarketSideSchema]),
});
export type Hip4MarketOutcome = z.infer<typeof hip4MarketOutcomeSchema>;

/** The outcomes of a question, or the one outcome of an isolated market with its two sides. */
export const hip4MarketOutcomesSchema = z.object({
  /** The most contracts first, ties to the lowest number; the fallback last. */
  rows: z.array(hip4MarketOutcomeSchema),
  /** The outcome the page opens on, the one `/hip4/markets` prices the market by. */
  leadOutcomeId: count,
  /** The sum of a question's prices, which last trades cannot give; null for an isolated outcome. */
  sum: z.object({ value: z.null(), reason: z.enum([HIP4_REASON.BOOKS_NOT_BUILT, HIP4_REASON.MARKET_CLOSED]) }).nullable(),
});
export type Hip4MarketOutcomes = z.infer<typeof hip4MarketOutcomesSchema>;

export const hip4MarketRulesSchema = z.object({
  /** The template the market is deployed from, its id and the same in words; null for a market without one. */
  template: z.object({ id: z.string(), label: z.string() }).nullable(),
  /** The template's rules filled with the market's values; written by a third party, shown verbatim. Null with `textReason`. */
  text: z.string().nullable(),
  /**
   * When the template registry the rules are written from was read, epoch ms: it is read once an hour, so it is not the
   * block's `readAt` (the list's). Null for a market without a template, and with no registry read.
   */
  templatesReadAt: time.nullable(),
  textReason: z.enum([HIP4_REASON.NO_TEMPLATE, HIP4_REASON.TEMPLATE_NOT_RENDERED]).nullable(),
  /** The market's values as written (`key:value|key:value`, or prose); may be empty. */
  raw: z.string(),
  /** Every date and time the rules write, in the order written: the key, the same in words, the instant. */
  times: z.array(z.object({ key: z.string(), label: z.string(), at: time })),
  /** The number the deployer wrote (its meaning is not documented: nothing is computed from it); null with `feeScaleReason`. */
  feeScale: nullableNumber,
  feeScaleReason: z.literal(HIP4_REASON.FEE_SCALE_ABSENT).nullable(),
});
export type Hip4MarketRules = z.infer<typeof hip4MarketRulesSchema>;

/** What a settled market no longer has. */
export const hip4GoneFigureSchema = z.enum(['rules', 'sideNames', 'deadline', 'feeScale', 'book', 'contracts24h', 'collateral', 'rank', 'lifeTrades', 'lifeNotional', 'lifeUsers']);

export const hip4MarketResultSchema = z.object({
  /**
   * The stored results of the market's outcomes, the lowest outcome number first. An outcome's first side pays
   * `result.fraction` USDC a contract, its second `1 - result.fraction`.
   */
  rows: z.array(hip4SettledRowSchema).min(1),
  /** What the page showed of the open market and a settled one no longer has, each with its reason; empty while the market is listed. */
  gone: z.array(z.object({ figure: hip4GoneFigureSchema, reason: z.string() })),
});
export type Hip4MarketResult = z.infer<typeof hip4MarketResultSchema>;

export const hip4MarketPageSchema = z.object({
  asOf: hip4AsOfSchema,
  /** The pair of the address asked for. */
  asked: hip4MarketRefSchema,
  head: blockSchema(hip4MarketHeadSchema),
  /** `unavailable` for a settled market. */
  outcomes: blockSchema(hip4MarketOutcomesSchema),
  /** `unavailable` for a settled market. */
  rules: blockSchema(hip4MarketRulesSchema),
  /** `unavailable` while no result of the market is held. */
  result: blockSchema(hip4MarketResultSchema),
});
export type Hip4MarketPage = z.infer<typeof hip4MarketPageSchema>;

/** One hour of the trades of a side coin: open time, first, highest, lowest and last price, contracts, trades. */
export const hip4CandleSchema = z.object({ t: time, o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number(), n: count });
export type Hip4Candle = z.infer<typeof hip4CandleSchema>;

export const hip4MarketCandlesSchema = z.object({
  /** The market the outcome belongs to. */
  market: hip4MarketRefSchema,
  asked: hip4MarketRefSchema,
  outcomeId: count,
  /** The first side's coin: the candles are those of its trades. */
  coin: z.string(),
  interval: z.literal('1h'),
  /** How far back the candles go from the reading. */
  windowMs: count,
  /** The oldest first. A source gives no candle for an hour without any, or a flat one: it is passed on as given. */
  candles: blockSchema(z.object({ rows: z.array(hip4CandleSchema) })),
});
export type Hip4MarketCandles = z.infer<typeof hip4MarketCandlesSchema>;
