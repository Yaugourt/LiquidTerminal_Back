import { z } from 'zod';

/**
 * `GET /dat/overview`, in the `{ success: true, data }` envelope: what public companies state, in dated documents, that they
 * hold in HYPE. The statements are a table kept by hand (`src/constants/dat.statements.ts`); the price and the supply are the
 * spot poller's copy, the daily closes the HYPE section's.
 *
 * Units: HYPE for amounts, dollars (`...Usd`), fractions for shares (0.05 is 5 %), epoch ms for `readAt`, `YYYY-MM-DD` for days.
 * A figure that cannot be known is `null`, never 0, and a machine code says why.
 *
 * Two rules a reader must keep:
 * - a statement is not a balance: it is what a document says, as of a day;
 * - `roundedTo` is how finely a figure is known (1: to the unit). Anything above 1 is printed rounded and marked "about".
 */

export const DAT_REASON = {
  /** The spot poller has no copy, or the copy has no time or no HYPE pair: no price, no supply. */
  MARKET_NO_DATA: 'DAT_MARKET_NO_DATA',
  /** The copy is past its limit: the figures are the last ones read, dated by `readAt`. */
  MARKET_STALE: 'DAT_MARKET_STALE',
  /** The HYPE section has no copy of the daily candles, or none that covers a statement. */
  CLOSES_NO_DATA: 'DAT_CLOSES_NO_DATA',
  /** The closes stop before yesterday: nobody asked for a page of the HYPE section since, or its source is down. */
  CLOSES_BEHIND: 'DAT_CLOSES_BEHIND',
} as const;

export const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const nullableNumber = z.number().nullable();

/** An amount of HYPE and how finely it is known. */
export const amountSchema = z.object({ hype: z.number().nonnegative(), roundedTo: z.number().int().positive() });
export type Amount = z.infer<typeof amountSchema>;

/**
 * - `exact`: the document writes the figure to the unit.
 * - `rounded`: it writes a rounded figure ("38.9M").
 * - `approximate`: it says "approximately".
 */
export const precisionSchema = z.enum(['exact', 'rounded', 'approximate']);
/**
 * Where the as-of day comes from:
 * - `stated`: given for the figure itself.
 * - `elsewhere`: given in the document, not beside the figure (a footnote, other rows of the same column).
 * - `release`: the document gives none for the amount: the day is the one of the release.
 */
export const asOfFromSchema = z.enum(['stated', 'elsewhere', 'release']);

/** What the company publishes in the same document. A field the document does not give is null; it is never computed. */
export const costSchema = z.object({ perHypeUsd: nullableNumber, totalUsd: nullableNumber });
export const documentSchema = z.object({
  /** The form on the public register: "8-K Ex. 99.2", "10-Q". */
  form: z.string().min(1),
  title: z.string().min(1),
  url: z.url({ protocol: /^https$/, hostname: /^www\.sec\.gov$/ }),
});

/**
 * Against the previous as-of day of the same company:
 * - `first`: no earlier statement in the table.
 * - `sameDay`: another document gives a figure for the same day and is the one kept: a restatement, not a change.
 * - `changed`: the difference, as finely known as the coarser of the two figures.
 */
export const changeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('first') }),
  z.object({ kind: z.literal('sameDay') }),
  z.object({ kind: z.literal('changed'), hype: z.number(), roundedTo: z.number().int().positive(), since: daySchema }),
]);

export const statementSchema = z.object({
  id: z.string(),
  companyId: z.string(),
  /** The statement kept for this company: the newest as-of day, then the newest document. */
  latest: z.boolean(),
  asOf: daySchema,
  asOfFrom: asOfFromSchema,
  /** Whole UTC days between `asOf` and the moment of the answer. */
  ageDays: z.number().int(),
  publishedOn: daySchema,
  hype: z.number().positive(),
  roundedTo: z.number().int().positive(),
  precision: precisionSchema,
  /** The figure counts liquid staking tokens. */
  withLiquidStaking: z.boolean(),
  /** The sentence, or the line of the table, that carries the figure. */
  sentence: z.string(),
  sentenceIs: z.enum(['sentence', 'tableLine']),
  /** Where it is in the document. */
  place: z.string(),
  document: documentSchema,
  cost: costSchema.nullable(),
  /** How the document says the HYPE is held; null when it does not say. */
  heldAs: z.string().nullable(),
  note: z.string().nullable(),
  change: changeSchema,
});
export type Statement = z.infer<typeof statementSchema>;

/** A company with its latest statement put against the market. The three figures are estimates: they mix two dates. */
export const companySchema = z.object({
  id: z.string(),
  name: z.string(),
  ticker: z.string(),
  latestId: z.string(),
  shareOfCirculating: nullableNumber,
  shareOfTotal: nullableNumber,
  valueUsd: nullableNumber,
});

export const marketSchema = z
  .object({
    status: z.enum(['ok', 'stale', 'unavailable']),
    /** When the copy was written; null when there is none. */
    readAt: z.number().int().nullable(),
    reasons: z.array(z.string()),
    /** HYPE/USDC spot mark price, circulating and total supply: one read. */
    data: z.object({ priceUsd: z.number().positive(), circulating: z.number().positive(), total: z.number().positive() }).nullable(),
  })
  .refine(({ status, data, readAt }) => (status === 'unavailable') === (data === null) && (data === null) === (readAt === null), { message: 'data and readAt are null exactly when the market is unavailable' });
export type Market = z.infer<typeof marketSchema>;

/** The daily closes of HYPE/USDC, to put against the costs the companies publish. */
export const closesSchema = z
  .object({
    status: z.enum(['ok', 'stale', 'unavailable']),
    /** When the candles were read; null when there are none. */
    readAt: z.number().int().nullable(),
    reasons: z.array(z.string()),
    /** One close per full UTC day, from the first day a statement is given for, oldest first. */
    data: z.object({ days: z.array(daySchema).min(1), usd: z.array(z.number().positive()) }).nullable(),
  })
  .refine(({ status, data, readAt }) => (status === 'unavailable') === (data === null) && (data === null) === (readAt === null), { message: 'data and readAt are null exactly when the closes are unavailable' })
  .refine(({ data }) => data === null || data.days.length === data.usd.length, { message: 'one close per day' });
export type Closes = z.infer<typeof closesSchema>;

export const datOverviewSchema = z.object({
  /** The day the table was last checked against its documents. */
  checkedOn: daySchema,
  /** A statement older than this carries a mark. */
  oldAfterDays: z.number().int(),
  market: marketSchema,
  closes: closesSchema,
  /** The latest statement of each company added up: figures of different days and kinds, never a current total. */
  sum: amountSchema.extend({
    companies: z.number().int(),
    from: daySchema,
    fromAgeDays: z.number().int(),
    to: daySchema,
    toAgeDays: z.number().int(),
    /** The part whose figures count liquid staking tokens. */
    withLiquidStaking: amountSchema,
    /** The part whose figures are rounded or approximate. */
    notExact: amountSchema,
    shareOfCirculating: nullableNumber,
    shareOfTotal: nullableNumber,
    valueUsd: nullableNumber,
  }),
  /** The largest latest statement first. */
  companies: z.array(companySchema),
  /** The newest as-of day first. */
  statements: z.array(statementSchema),
});
export type DatOverview = z.infer<typeof datOverviewSchema>;
