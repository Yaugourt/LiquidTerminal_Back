import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { projectsHistorySchema } from './history';

/**
 * What `GET /projects/overview` answers inside the standard `{ success: true, data }` envelope: the figures of the
 * Projects Overview, one block per panel.
 *
 * The directory is content typed by moderators or imported, not a measure of the chain: every count is a number of
 * rows of our list, never "the size of the ecosystem". Figures of protocols come from a third-party index (a public,
 * keyless TVL and fees index read through our own proxy): their block has no source of ours (`source: []`) and says
 * `origin: 'third-party-index'`; they are never summed with a figure of ours and never summed across projects.
 *
 * Times are epoch milliseconds, shares are fractions (0.294 = 29.4 %), money is US dollars, absence is `null`, never 0.
 */

const count = z.number().int();
const nullableNumber = z.number().nullable();

/** A day of the directory as `YYYY-MM-DD` (UTC). */
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** When each input was read: the directory table, and our copy of the third-party index. */
export const projectsAsOfSchema = z.object({
  directoryAt: count.nullable(),
  indexAt: count.nullable(),
});
export type ProjectsAsOf = z.infer<typeof projectsAsOfSchema>;

/** `glance`: the directory at a glance. Each figure appears here once; the other panels say other things. */
export const projectsGlanceSchema = z.object({
  /** Rows of the directory. */
  listed: count,
  /** Rows created in the 30 days before the read. */
  addedLast30d: count,
  /** The most recent creation day and the rows created that day (the directory grows in batches). Null with no row. */
  lastBatch: z.object({ day: daySchema, added: count }).nullable(),
  /** Categories after merging spelling variants ("sociafi" and "Socialfi" are one). */
  categories: count,
  /** Rows linked to the third-party index by a slug typed by a moderator. */
  linkedToIndex: count,
  /** Rows with a website. */
  sitesListed: count,
  /** Websites checked by Liquid Terminal: no link check exists yet, so always null (reason `LINKS_NOT_CHECKED`). */
  sitesChecked: count.nullable(),
  /** The newest write on any row (created or updated); null with no row. */
  lastWriteAt: count.nullable(),
  /** Public goods approved by a moderator. The pending and rejected counts are for moderators and are not sent. */
  publicGoodsApproved: count.nullable(),
});
export type ProjectsGlance = z.infer<typeof projectsGlanceSchema>;

/** One category: its display label, the ids of the variants merged under it, and the rows that carry it. */
export const projectsCategoryRowSchema = z.object({
  label: z.string(),
  ids: z.array(count),
  projects: count,
});
export type ProjectsCategoryRow = z.infer<typeof projectsCategoryRowSchema>;

/** `byCategory`: every category with its rows, the largest first (ties by label). A row with two categories counts in both. */
export const projectsByCategorySchema = z.object({
  rows: z.array(projectsCategoryRowSchema),
  /** Rows with no category. */
  uncategorized: count,
});
export type ProjectsByCategory = z.infer<typeof projectsByCategorySchema>;

/** A creation day of the directory and the rows created on it. */
export const projectsBatchSchema = z.object({ day: daySchema, added: count });

/** `batches`: the creation days of the directory, the newest first. Dates come in batches: an import, not a launch. */
export const projectsBatchesSchema = z.object({
  /** The newest creation days, at most `PROJECTS_OVERVIEW_BATCHES`. */
  rows: z.array(projectsBatchSchema),
  /** The days with the most rows, over every creation day and not among `rows` alone: the most first, the newest on a tie, at most `PROJECTS_OVERVIEW_LARGEST_BATCHES`. */
  largest: z.array(projectsBatchSchema),
  /** Distinct creation days over the whole directory. */
  days: count,
});
export type ProjectsBatches = z.infer<typeof projectsBatchesSchema>;

/**
 * Why a linked project has no change over 7 days. The change is computed from the days we store (`project_tvl_day`), on
 * Hyperliquid alone: the index's own change is not relayed, it can contradict the index's own daily figures.
 */
export const projectsIndexGapSchema = z.enum([
  /** One of the two days is not stored, or the last stored day is more than three days old. */
  'not_stored',
  /** The stored days could not be read. */
  'not_read',
  /** Under the floor at the start of the 7 days: a change from so little says nothing. */
  'small_before',
]);
export type ProjectsIndexGap = z.infer<typeof projectsIndexGapSchema>;

/** One linked project with its figures in the third-party index. */
export const projectsIndexRowSchema = z.object({
  projectId: count,
  title: z.string(),
  logo: z.string().nullable(),
  /** The categories of the row, as display labels. */
  categories: z.array(z.string()),
  /** TVL on Hyperliquid L1, as the index reports it for the slug's group. */
  hlTvl: z.number(),
  /** How many products of the index this figure adds up (the index groups the products of one parent); null when the group is not in the copy. */
  products: count.nullable(),
  /** Change of its TVL on Hyperliquid over the 7 days to `change7dTo`, a fraction; null with its reason in `change7dGap`. */
  change7d: nullableNumber,
  change7dGap: projectsIndexGapSchema.nullable(),
  /** Fees over 24 hours on Hyperliquid L1 (the index's overview of the chain); null when the index gives none. */
  fees24h: nullableNumber,
});
export type ProjectsIndexRow = z.infer<typeof projectsIndexRowSchema>;

/** `byValue`: the linked projects by value deposited on Hyperliquid, as the third-party index reports it. A list, not a ranking. */
export const projectsByValueSchema = z.object({
  origin: z.literal('third-party-index'),
  /** Every linked row with a TVL at or above the floor (at most `PROJECTS_OVERVIEW_BY_VALUE`), the largest TVL on Hyperliquid first (ties by title). */
  rows: z.array(projectsIndexRowSchema),
  /** Rows linked to the index (the scope of the list). */
  linked: count,
  /** Linked rows with a TVL on Hyperliquid at or above the floor. */
  withTvl: count,
  /** Linked rows with a TVL on Hyperliquid under the floor: not shown. */
  underFloor: count,
  /** Linked rows with fees above zero over 24 hours, with a TVL or not: the same rows as `earners` of the Directory. */
  withFees: count,
  /** The last day of every `change7d`, 00:00 UTC; null when no stored day can be used. */
  change7dTo: daySchema.nullable(),
  /** The floor under which a TVL is not shown, in dollars. */
  floorUsd: z.number(),
});
export type ProjectsByValue = z.infer<typeof projectsByValueSchema>;

/** One project over the window: its TVL on Hyperliquid at both ends, and the change between them. */
export const projectsMoveRowSchema = z.object({
  projectId: count,
  title: z.string(),
  logo: z.string().nullable(),
  fromUsd: z.number(),
  toUsd: z.number(),
  /** `toUsd / fromUsd - 1`, a fraction. */
  change: z.number(),
});
export type ProjectsMoveRow = z.infer<typeof projectsMoveRowSchema>;

/**
 * `moves`: the change of each linked project's TVL on Hyperliquid over 30 days beside the change of HYPE itself. TVL is in
 * dollars: deposits made in HYPE move with its price, deposits in stablecoins do not, and the index does not say here which is
 * which. TVL is the index's figure; HYPE is Hyperliquid's HYPE/USDC daily close. Read once a day.
 */
export const projectsMovesSchema = z.object({
  origin: z.literal('third-party-index'),
  /** Both ends are 00:00 UTC. */
  from: count,
  to: count,
  days: count,
  hype: z.object({ fromUsd: z.number(), toUsd: z.number(), change: z.number() }),
  /** The largest rise first. */
  rows: z.array(projectsMoveRowSchema),
  /** A project under this many dollars at the start has no row. */
  floorUsd: z.number(),
  underFloor: count,
  /** The index has no point for one of the two days. */
  withoutPoint: count,
  /** The history could not be read: asked again within the hour. */
  notRead: count,
});
export type ProjectsMoves = z.infer<typeof projectsMovesSchema>;

export const projectsOverviewSchema = z.object({
  asOf: projectsAsOfSchema,
  glance: blockSchema(projectsGlanceSchema),
  byCategory: blockSchema(projectsByCategorySchema),
  batches: blockSchema(projectsBatchesSchema),
  byValue: blockSchema(projectsByValueSchema),
  moves: blockSchema(projectsMovesSchema),
  history: blockSchema(projectsHistorySchema),
});
export type ProjectsOverview = z.infer<typeof projectsOverviewSchema>;

/** Machine codes of the section's blocks. The front maps them to words. */
export const PROJECTS_REASON = {
  /** The directory table could not be read. */
  DIRECTORY_UNAVAILABLE: 'PROJECTS_DIRECTORY_UNAVAILABLE',
  /** The third-party index could not be read through the proxy. */
  INDEX_UNAVAILABLE: 'PROJECTS_INDEX_UNAVAILABLE',
  /** The served copy of the index is older than its TTL (a refresh failed). */
  INDEX_STALE: 'PROJECTS_INDEX_STALE',
  /** The daily reading of the TVL histories has not run yet, or its copy could not be read. */
  MOVES_NO_COPY: 'PROJECTS_MOVES_NO_COPY',
  /** That reading is switched off and no copy is left: nothing will read it. */
  MOVES_OFF: 'PROJECTS_MOVES_OFF',
  /** Some histories could not be read: `notRead` counts them. */
  MOVES_PARTIAL: 'PROJECTS_MOVES_PARTIAL',
  /** The window ended more than three days ago: the daily reading fails. */
  MOVES_STALE: 'PROJECTS_MOVES_STALE',
  /** No daily TVL is stored yet. */
  HISTORY_NO_DAYS: 'PROJECTS_HISTORY_NO_DAYS',
  /** The stored days could not be read: an error, not an absence. */
  HISTORY_NOT_READ: 'PROJECTS_HISTORY_NOT_READ',
  /** No daily TVL is stored and storing them is switched off. */
  HISTORY_OFF: 'PROJECTS_HISTORY_OFF',
  /** The last stored day is more than three days old. */
  HISTORY_STALE: 'PROJECTS_HISTORY_STALE',
  /** HYPE's daily closes are not held: nothing can be counted in HYPE. */
  HISTORY_NO_HYPE: 'PROJECTS_HISTORY_NO_HYPE',
  /** The row points to no series of the index with value on Hyperliquid. */
  HISTORY_NO_SERIES: 'PROJECTS_HISTORY_NO_SERIES',
  /** No link check exists: `sitesChecked` is null. */
  LINKS_NOT_CHECKED: 'PROJECTS_LINKS_NOT_CHECKED',
  /** The count of approved public goods could not be read. */
  PUBLIC_GOODS_UNAVAILABLE: 'PROJECTS_PUBLIC_GOODS_UNAVAILABLE',
} as const;
