import { z } from 'zod';
import { perpsReasonsSchema, perpsSourceSchema } from '../perps/status';

/**
 * Contract of the HIP-3 registrations: every attempt to register a market on a HIP-3 DEX, as the perp deploy feed
 * lists it (the same feed as `/market/auction/perp`), turned into one slim row by `src/services/hip3/hip3.registrations.ts`.
 * The Zod schemas are the source of truth, the types are inferred from them.
 *
 * Times are epoch milliseconds, money is HYPE as the feed gives it, addresses are whole (they are public chain
 * addresses, the front links them to its wallet tracker). Absence is `null`, never 0.
 */

/** Why an attempt failed, in the page's plain words (the feed's own text is always returned as well, in `error`). */
export const registrationCauseSchema = z.enum([
  'below_auction_price',
  'price_above_max',
  'auction_completed',
  'invalid_deployer',
  'invalid_dex',
  'stake_too_low',
  'unified_account',
  'abstractions_enabled',
  'name_charset',
  'name_length',
  'other',
]);
export type RegistrationCause = z.infer<typeof registrationCauseSchema>;

/** The five groups the causes fall in, `other` holding every text no pattern knows. */
export const registrationCauseGroupSchema = z.enum(['auction', 'deployer', 'stake', 'account', 'name', 'other']);
export type RegistrationCauseGroup = z.infer<typeof registrationCauseGroupSchema>;

/** `ok` is a registered market, `failed` an attempt the chain refused. */
export const registrationStatusSchema = z.enum(['ok', 'failed']);
export type RegistrationStatus = z.infer<typeof registrationStatusSchema>;

export const registrationRowSchema = z.object({
  time: z.number().int(),
  /** The signer, whole and lower case. */
  user: z.string(),
  /** The market as the signer wrote it (`xyz:GOLD`, or a bare name when the attempt was malformed). */
  market: z.string(),
  /**
   * The DEX the market belongs to, lower case. Null when the attempt does not name one in the form the chain uses
   * (an empty `dex`, or a market name without the `dex:` prefix): the page shows the name as written and does not
   * make up a DEX.
   */
  dex: z.string().nullable(),
  status: registrationStatusSchema,
  /** The feed's own error text, as sent; null for a registered market. */
  error: z.string().nullable(),
  /** Null for a registered market. */
  cause: registrationCauseSchema.nullable(),
  causeGroup: registrationCauseGroupSchema.nullable(),
  /** The gas as the feed signs it (positive until January 2026, negative after: the meaning is not settled). Null when the feed gives none (25 registered markets). */
  gasUsed: z.number().nullable(),
  /** Its absolute value. Nothing is ever summed: reserve deployments repeat the same figure. */
  gasAbs: z.number().nullable(),
  /** The signer set a `maxGas` of 0: a reserve deployment (the deploy actions' own definition). A request with no `maxGas` is not one. */
  reserve: z.boolean(),
  /** The request carries the parameters of a new DEX (a `schema`): by Hyperliquid's definition it is the first market of that DEX. */
  dexSchema: z.boolean(),
  hash: z.string(),
  block: z.number().int().nullable(),
});
export type RegistrationRow = z.infer<typeof registrationRowSchema>;

/**
 * What the loop keeps in Redis (`hip3:registrations:v1`): the parsed rows, newest first, and what could not be
 * made of the feed. Everything else (counts, windows, the DEX list) is worked out from it once per copy.
 */
export const registrationsCopySchema = z.object({
  /** When the feed was read, epoch ms. */
  readAt: z.number().int(),
  /** Rows the feed returned. */
  feedRows: z.number().int(),
  /** Rows in the older shape (`deployer`, `name`, `deployGas`): they repeat the first registrations in the current shape and are left out. */
  legacyRows: z.number().int(),
  /** Rows in a shape this version cannot read: counted, never shown, never guessed. */
  unreadRows: z.number().int(),
  /** Rows read but not kept because the digest holds at most `HIP3_REGISTRATIONS_MAX_ROWS` (the oldest go first). */
  droppedRows: z.number().int(),
  rows: z.array(registrationRowSchema),
  /** Per DEX, the time of its first successful registration that carries a schema (the creation of the DEX), over every row read, dropped ones included. */
  created: z.array(z.object({ dex: z.string(), createdAt: z.number().int() })),
});
export type RegistrationsCopy = z.infer<typeof registrationsCopySchema>;

export const registrationWindowSchema = z.enum(['30d', '90d', 'all']);
export type RegistrationWindow = z.infer<typeof registrationWindowSchema>;

export const registrationsQueryStatusSchema = z.enum(['ok', 'failed', 'all']);
export type RegistrationsQueryStatus = z.infer<typeof registrationsQueryStatusSchema>;

/**
 * What `GET /hip3/registrations` answers inside `{ success: true, data }`: one page of the attempts, newest first.
 *
 * - `status`, `readAt`, `source`, `reasons` are those of a block (`contracts/perps/overview.ts`); there is no
 *   `unavailable` here, no copy at all is a 503.
 * - `query` echoes what was asked, with the DEX in the registry's spelling (`none` is the literal for the attempts
 *   that name no DEX).
 * - `windowStartsAt` is the start of the window, `windowEndsAt` its end (the digest's read time, so that the
 *   counts do not move between two reads); both are null for `all`.
 * - `counts` are over the window and the DEX whatever `query.status` is, so that the two tabs can show their
 *   numbers from one answer.
 * - `truncated` is true only when the feed holds attempts older than the oldest row kept (`firstAt`) and the
 *   window reaches back to them.
 */
export const registrationsPageSchema = z.object({
  status: z.enum(['ok', 'stale', 'partial']),
  readAt: z.number().int(),
  source: z.array(perpsSourceSchema),
  reasons: perpsReasonsSchema,
  query: z.object({ status: registrationsQueryStatusSchema, dex: z.string().nullable(), window: registrationWindowSchema }),
  windowStartsAt: z.number().int().nullable(),
  windowEndsAt: z.number().int().nullable(),
  /** The oldest row kept, epoch ms; null when the digest holds none. */
  firstAt: z.number().int().nullable(),
  truncated: z.boolean(),
  counts: z.object({ ok: z.number().int(), failed: z.number().int() }),
  /** Rows after every filter, the page excluded. */
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pages: z.number().int(),
  rows: z.array(registrationRowSchema),
});
export type RegistrationsPage = z.infer<typeof registrationsPageSchema>;

/** One of the latest successful registrations, as the Overview lists it. */
export const registrationLatestSchema = registrationRowSchema.pick({ time: true, dex: true, market: true, user: true, hash: true });
export type RegistrationLatest = z.infer<typeof registrationLatestSchema>;

/**
 * The `registrations` block of `GET /hip3/overview`. The two 30-day counts are over the window that ends at the
 * block's `readAt`, the others over every row kept; `firstAt` is the oldest of them.
 */
export const hip3RegistrationsOverviewSchema = z.object({
  latest: z.array(registrationLatestSchema),
  counts: z.object({
    registered30d: z.number().int(),
    failed30d: z.number().int(),
    registered: z.number().int(),
    failed: z.number().int(),
    firstAt: z.number().int().nullable(),
  }),
});
export type Hip3RegistrationsOverview = z.infer<typeof hip3RegistrationsOverviewSchema>;

/**
 * The attempts to register a market by UTC month, from the month of the oldest attempt kept to the month of the digest's
 * read, a month with none included as 0. The first month starts at `firstAt` and the last one ends at the block's
 * `readAt`: neither is a whole month. No window applies.
 */
export const hip3RegistrationsByMonthSchema = z.object({
  /** `YYYY-MM`, oldest first; the arrays below are aligned on it. */
  months: z.array(z.string().regex(/^\d{4}-\d{2}$/)),
  registered: z.array(z.number().int()),
  failed: z.array(z.number().int()),
  /** The registered markets of each month by DEX, the DEX with the most first. `dex: null`: the market's name does not carry its DEX. Their sum is `registered`. */
  byDex: z.array(z.object({ dex: z.string().nullable(), registered: z.array(z.number().int()) })),
  /** The oldest attempt kept, epoch ms; null with no attempt. */
  firstAt: z.number().int().nullable(),
});
export type Hip3RegistrationsByMonth = z.infer<typeof hip3RegistrationsByMonthSchema>;
