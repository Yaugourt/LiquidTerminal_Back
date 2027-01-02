import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { marketEventKindSchema } from '../perps/market';

/**
 * Contract of the HIP-3 events journal: the changes the section's copies went through, written by the tracker
 * (`hip3.events.service.ts`) into `hip3_dex_event`, united with the market changes the Perpetuals journal already
 * keeps for HIP-3 markets (`perp_market_events`). The Zod schemas are the source of truth, the types are inferred from them.
 *
 * What an event is:
 * - `time` is the minute the change was FIRST SEEN in, `confirmedAt` the moment it had held long enough to be written.
 *   The journal sees changes, it does not know when they happened: an event is dated by the tracker's own look, never
 *   by a guess. A change that was already there when the journal began has no event, and no date.
 * - `from` and `to` are the values before and after as text, null where the kind has none (`dex_listed` has no value).
 * - `source` names the copy that proved the change (`digest`, `metas`, `caps`, `limits`, `registry`); a market row
 *   (`scope: "market"`) says `market_journal`.
 *
 * Units: dollars in whole numbers for a cap, HYPE in whole numbers for a stake, epoch milliseconds for times, addresses
 * in lower case. Absence is `null`.
 */

/** The kinds `hip3_dex_event` holds, in the order of the section's pages. */
export const HIP3_DEX_EVENT_KINDS = [
  'dex_listed',
  'dex_halted',
  'dex_resumed',
  'fee_scale',
  'growth_mode',
  'deployer_changed',
  'oracle_updater_changed',
  'fee_recipient_changed',
  'sub_deployers_changed',
  'cap_changed',
  'stake_low',
  'stake_withdrawal',
] as const;
export const hip3DexEventKindSchema = z.enum(HIP3_DEX_EVENT_KINDS);
export type Hip3DexEventKind = z.infer<typeof hip3DexEventKindSchema>;

/** The copies that can prove a change. */
export const HIP3_EVENT_SOURCES = ['digest', 'metas', 'caps', 'limits', 'registry'] as const;
export const hip3EventSourceSchema = z.enum(HIP3_EVENT_SOURCES);
export type Hip3EventSource = z.infer<typeof hip3EventSourceSchema>;

/** Every kind a row of the answer can have: the DEX kinds, then the market kinds of the Perpetuals journal. */
export const hip3EventKindSchema = z.enum([...HIP3_DEX_EVENT_KINDS, ...marketEventKindSchema.options]);
export type Hip3EventKind = z.infer<typeof hip3EventKindSchema>;

/** One row of the journal: a change of a DEX, or of one of its markets. */
export const hip3EventRowSchema = z.object({
  /** The minute the change was first seen in, epoch ms. */
  time: z.number().int(),
  /** When it was written, after it had held for the confirmation time, epoch ms; null for a market row (that journal keeps one time only). */
  confirmedAt: z.number().int().nullable(),
  scope: z.enum(['dex', 'market']),
  /** The DEX's code in the spelling the registry gives it. For a market row, the prefix of its id. */
  dex: z.string(),
  /** The market's id (`xyz:SOXL`) for a market row, null for a DEX row. */
  market: z.string().nullable(),
  kind: hip3EventKindSchema,
  from: z.string().nullable(),
  to: z.string().nullable(),
  source: z.enum([...HIP3_EVENT_SOURCES, 'market_journal']),
});
export type Hip3EventRow = z.infer<typeof hip3EventRowSchema>;

/** The latest halt or resume of a DEX the journal wrote, kept apart from the rows so that an old halt is never lost behind 300 newer rows. */
export const hip3EventHaltSchema = z.object({
  kind: z.enum(['dex_halted', 'dex_resumed']),
  time: z.number().int(),
  confirmedAt: z.number().int(),
});
export type Hip3EventHalt = z.infer<typeof hip3EventHaltSchema>;

/** What the scheduler's view holds (`hip3:events:v1`): rows from the database and two facts of the tracker, with nothing worked out from the market snapshot. */
export const hip3EventsViewSchema = z.object({
  /** The newest rows of both journals, newest first, at most `HIP3_EVENTS_VIEW_ROWS`. */
  rows: z.array(hip3EventRowSchema),
  /** By DEX code (lower case), the latest halt or resume. */
  halts: z.record(z.string(), hip3EventHaltSchema),
  /** When the journal began (epoch ms); null while the tracker has not stored a first state. */
  since: z.number().int().nullable(),
  /** The last moment the tracker read a copy it could trust (epoch ms); null when it never did, or not for a day. */
  lookedAt: z.number().int().nullable(),
});
export type Hip3EventsView = z.infer<typeof hip3EventsViewSchema>;

/** The data of the `events` block of `GET /hip3/events`. */
export const hip3EventsDataSchema = z.object({
  since: z.number().int().nullable(),
  lookedAt: z.number().int().nullable(),
  /** Rows of the view that match the filters, and how many of them are returned (the newest, at most `HIP3_EVENTS_ANSWER_ROWS`). */
  matching: z.number().int(),
  rows: z.array(hip3EventRowSchema),
});
export type Hip3EventsData = z.infer<typeof hip3EventsDataSchema>;

/** What `GET /hip3/events` answers: the filters as applied (the DEX in the registry's spelling) and the block. */
export const hip3EventsSchema = z.object({
  /** When the view the answer is made from was computed, epoch ms. */
  updatedAt: z.number().int(),
  query: z.object({ dex: z.string().nullable(), kind: hip3EventKindSchema.nullable() }),
  events: blockSchema(hip3EventsDataSchema),
});
export type Hip3Events = z.infer<typeof hip3EventsSchema>;
