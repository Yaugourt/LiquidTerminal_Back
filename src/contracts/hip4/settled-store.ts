import { z } from 'zod';
import { hip4GapSchema } from './fills';
import { hip4SettledRowSchema } from './settled';

/**
 * What the settlement tracker keeps in Redis (`constants/hip4.ts`): the head, the rows of each UTC day, the counts per
 * day and its own state. Written together (one transaction) and parsed back, so a copy of another version is ignored
 * rather than trusted. Times are epoch ms.
 */

const time = z.number().int();
const count = z.number().int().min(0);

/** What a market says of itself, kept while its outcome is listed: a departed outcome can no longer be asked. */
const identityShape = hip4SettledRowSchema.pick({ market: true, title: true, outcomeName: true, category: true, deployer: true, closesAt: true, closesKey: true }).shape;

/** What was known of an outcome at the last reading that listed it. */
export const hip4TrackedSchema = z.object({
  ...identityShape,
  outcomeId: count,
  listedAt: time,
  /** 24 h contracts of the outcome itself: who is read first. */
  traded: z.number().nullable(),
  /** The market's figures. */
  before: z.object({ contracts24h: z.number().nullable(), collateralUsdc: z.number().nullable() }),
  /** Since when a reading that may be partial has lacked it; null while it is listed. */
  missing: z.object({ since: time, readings: count }).nullable(),
});
export type Hip4Tracked = z.infer<typeof hip4TrackedSchema>;

/** An outcome gone from the list whose result is still to be read. */
export const hip4PendingSchema = hip4TrackedSchema.omit({ missing: true }).extend({
  /** The first reading without it. */
  goneAt: time,
  /** Times its result was asked, whatever came back. */
  tries: count,
  /** Times Hyperliquid answered that it is not settled. */
  notSettled: count,
  nextTryAt: time,
});
export type Hip4Pending = z.infer<typeof hip4PendingSchema>;

export const hip4SettledTrackerSchema = z.object({
  /** The reading of the list the state is of; null before the first. */
  listedAt: time.nullable(),
  known: z.array(hip4TrackedSchema),
  pending: z.array(hip4PendingSchema),
  /** Gone, result never read: `at` is when it was seen gone. */
  unread: z.array(z.object({ id: count, at: time })),
  fallbacks: z.array(count),
  /** The last read of `settledOutcome`. */
  lastReadAt: time.nullable(),
  /** The first read of the provider's history: its results, then the names of its markets. */
  seed: z.object({ phase: z.enum(['results', 'names', 'done']), offset: count, pages: count }),
  /** The last reconcile with the provider's first page. */
  reconciledAt: time.nullable(),
  providerRetryAt: time,
});
export type Hip4SettledTracker = z.infer<typeof hip4SettledTrackerSchema>;

/** `[yes, no, fraction]` results of one UTC day. */
export const hip4DayCountsSchema = z.tuple([count, count, count]);
export type Hip4DayCounts = z.infer<typeof hip4DayCountsSchema>;

export const hip4SettledHeadSchema = z.object({
  /** Grows with every write; with `savedAt` it names one state of the store. */
  revision: count,
  savedAt: time,
  /** The reading of the market list the tracker last followed. */
  listedAt: time.nullable(),
  /** Since when every market that leaves the list is followed. */
  followedSince: time.nullable(),
  gaps: z.array(hip4GapSchema),
  pending: count,
  unread: count,
  /** Instant of the newest row that left the store: nothing at or before it is added again. */
  floor: time.nullable(),
  /** The provider's history has been read. */
  seeded: z.boolean(),
  /** The last successful read of the provider. */
  providerAt: time.nullable(),
  /** UTC day to the version of its rows. */
  chunks: z.record(z.string(), time),
  daysVersion: time,
});
export type Hip4SettledHead = z.infer<typeof hip4SettledHeadSchema>;

export const hip4SettledChunkSchema = z.object({ rows: z.array(hip4SettledRowSchema) });
export const hip4SettledDaysCopySchema = z.object({ days: z.record(z.string(), hip4DayCountsSchema) });
