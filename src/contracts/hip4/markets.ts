import { z } from 'zod';

/**
 * The market list copy the HIP-4 loop keeps in Redis (`constants/hip4.ts`): Hyperliquid's `outcomeMeta` reduced to
 * what the section reads, and the template registry. The loop writes it and the reader parses it back, so a copy from
 * another version is ignored rather than trusted. Times are epoch ms.
 *
 * An outcome is one tradable proposition with two sides, the coins `#<10 x outcome>` and `#<10 x outcome + 1>`. A
 * question groups outcomes (a match: two teams and a draw) and has a residual `fallback` outcome; an outcome that no
 * question lists stands alone.
 */

const id = z.number().int().min(0);

/** One outcome as Hyperliquid lists it. */
export const hip4OutcomeSchema = z.object({
  id,
  /** `template:binaryPrice`, `template fallback`, `Recurring`: a template reference or a deployer's own label, never a title by itself. */
  name: z.string(),
  /** `key:value|key:value` rules of the market (the keywords of its template); may be empty. */
  description: z.string(),
  /** The names of the two sides as listed (`template:Yes`); empty when the list gives none. */
  sides: z.array(z.string()),
  /** The deployer's registry name (`out`); null on the protocol's own markets, which have no deployer. */
  venue: z.string().nullable(),
  /** The deployer's fee scale; null when the outcome carries none. */
  feeScale: z.number().nullable(),
});
export type Hip4Outcome = z.infer<typeof hip4OutcomeSchema>;

/** One question: named outcomes, a fallback, and the named outcomes that already settled. */
export const hip4QuestionSchema = z.object({
  id,
  name: z.string(),
  description: z.string(),
  /** The residual outcome ("none of the above"); null when the question has none. */
  fallback: id.nullable(),
  named: z.array(id),
  settledNamed: z.array(id),
});
export type Hip4Question = z.infer<typeof hip4QuestionSchema>;

/** One permission a deployer has handed to other addresses, and who holds it. */
export const hip4DelegationSchema = z.object({
  /** The permission as Hyperliquid names it (`settleOutcome`). */
  permission: z.string(),
  /** The addresses that hold it: lower case, without repeats, sorted. Empty is a fact (nobody holds it). */
  holders: z.array(z.string()),
});
export type Hip4Delegation = z.infer<typeof hip4DelegationSchema>;

/** One entry of Hyperliquid's deployer registry. */
export const hip4DeployerSchema = z.object({
  /** The short name markets carry in `venue`. */
  venue: z.string(),
  address: z.string(),
  /**
   * What the deployer has delegated (`subDeployers`). Absent when the copy was written before this version read it, or
   * when Hyperliquid's row for this deployer is in a shape this version cannot read: absent is "not known", an empty
   * list is "delegated nothing". Never filled in with a guess.
   */
  delegations: z.array(hip4DelegationSchema).optional(),
});
export type Hip4Deployer = z.infer<typeof hip4DeployerSchema>;

/** One entry of Hyperliquid's template registry: the formats a market's title and rules are rendered from. */
export const hip4TemplateSchema = z.object({
  id: z.string(),
  /** The title format, `{perp} above {threshold} at {time}?`. */
  name: z.string(),
  /** The rules format. */
  description: z.string(),
  /** `[keyword, type]` pairs (`['time', 'dateTime']`). */
  keywords: z.array(z.tuple([z.string(), z.string()])),
});
export type Hip4Template = z.infer<typeof hip4TemplateSchema>;

export const hip4MarketsCopySchema = z.object({
  /** When `outcomeMeta` was read, epoch ms (the start of the pass: the list is for that moment). */
  readAt: z.number().int(),
  source: z.literal('hyperliquid'),
  outcomes: z.array(hip4OutcomeSchema),
  questions: z.array(hip4QuestionSchema),
  deployers: z.array(hip4DeployerSchema),
  /** Rows of the answer this version could not read and left out. */
  unreadRows: z.number().int().min(0),
  /** The template registry with its own read time; null while it has never been read. */
  templates: z.object({ readAt: z.number().int(), rows: z.array(hip4TemplateSchema) }).nullable(),
});
export type Hip4MarketsCopy = z.infer<typeof hip4MarketsCopySchema>;
