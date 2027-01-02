import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { projectHistorySchema } from './history';
import { projectsIndexGapSchema as indexGapSchema } from './overview';

/**
 * What `GET /projects/directory` and `GET /projects/:slug` answer inside the standard `{ success: true, data }`
 * envelope. Both read one catalogue: the directory rows with what the third-party index gives the linked ones.
 *
 * A row is content typed by a moderator or imported. Its day is the day the row was written in our list (an import
 * day), never a launch date: `addedSameDay` says how many rows share it. The description of a row is never sent.
 * Figures of the index are on Hyperliquid only, `null` when absent with the reason in `state` or `change7dGap`.
 */

const count = z.number().int();
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Why a row has no figure of the index, or `figures` when it has one. */
export const indexStateSchema = z.enum(['figures', 'not_linked', 'under_floor', 'not_reported', 'not_read']);

export const catalogueIndexSchema = z.object({
  state: indexStateSchema,
  /** Value deposited on Hyperliquid, US dollars; null unless `state` is `figures`. */
  hlTvl: z.number().nullable(),
  /** Change over the 7 days to the answer's `change7dTo` as a fraction, from the days we store; null with its reason in `change7dGap`. */
  change7d: z.number().nullable(),
  change7dGap: indexGapSchema.nullable(),
  /** Fees over 24 hours on Hyperliquid; null when the index gives none. */
  fees24h: z.number().nullable(),
  /** Products of one parent the figure adds up (more than 1 when the index groups them); null when unknown. */
  products: count.nullable(),
});

export const catalogueRowSchema = z.object({
  id: count,
  /** The other rows of the table that are this project under another spelling: their numbers still name it. */
  mergedIds: z.array(count),
  slug: z.string(),
  title: z.string(),
  logo: z.string().nullable(),
  /** Category labels, merged by spelling, A to Z. */
  categories: z.array(z.string()),
  /** `secure` is false for an http address, null when the row gives no scheme. */
  website: z.object({ url: z.string(), host: z.string(), secure: z.boolean().nullable() }).nullable(),
  links: z.object({ x: z.string().nullable(), discord: z.string().nullable(), telegram: z.string().nullable() }),
  ticker: z.string().nullable(),
  /** The UTC day the row was written in the directory (an import day). */
  addedDay: daySchema,
  /** Rows written the same day, this one included. */
  addedSameDay: count,
  index: catalogueIndexSchema,
});

export const directorySortSchema = z.enum(['name', 'added', 'category', 'tvl']);
export const directoryDataSchema = z.enum(['all', 'index', 'none']);

/** Rows of a group that list each kind of link, and those linked to the index. A link is listed, not checked. */
export const directoryContactsSchema = z.object({ rows: count, website: count, x: count, discord: count, telegram: count, index: count });

export const directoryListSchema = z.object({
  rows: z.array(catalogueRowSchema),
  /** Rows that match every filter. */
  total: count,
  /** Rows of the directory. */
  listed: count,
  page: count,
  pages: count,
  limit: count,
  sort: directorySortSchema,
  query: z.string(),
  /** The category filter applied, null for all; `unknown` when the asked label matches no category. */
  category: z.object({ label: z.string(), unknown: z.boolean() }).nullable(),
  data: directoryDataSchema,
  /** Each category with the rows that match the other filters (search and data). */
  categories: z.array(z.object({ label: z.string(), count })),
  /** Rows linked to the index or not, and those with a figure shown, under the search and category filters. */
  attached: z.object({ index: count, none: count, withFigures: count }),
  /** Every row of the filtered list with a TVL on Hyperliquid, the largest first, whatever the page: a row without one is not at zero. */
  figures: z.array(z.object({ slug: z.string(), title: z.string(), hlTvl: z.number(), fees24h: z.number().nullable() })),
  /** Every row of the filtered list with fees above zero over 24 hours on Hyperliquid, the most first, whatever the page: `hlTvl` is null for one without a TVL shown. */
  earners: z.array(z.object({ slug: z.string(), title: z.string(), hlTvl: z.number().nullable(), fees24h: z.number() })),
  /** The last day of every `change7d`, 00:00 UTC; null when no stored day can be used. */
  change7dTo: daySchema.nullable(),
  /** What the rows of the filtered list say of who is behind them: all of them, then by category (a row with two is in both). */
  contacts: z.object({ all: directoryContactsSchema, categories: z.array(directoryContactsSchema.extend({ label: z.string() })) }),
});

export const projectsDirectorySchema = z.object({
  asOf: z.object({ directoryAt: z.number().nullable(), indexAt: z.number().nullable() }),
  list: blockSchema(directoryListSchema),
});

export const projectFactsSchema = z.object({
  row: catalogueRowSchema,
  /** Links to other sections of Liquid Terminal: none is kept yet, a link is never guessed from a name. */
  sectionLinks: z.array(z.object({ section: z.string(), href: z.string() })),
});

export const projectIndexSchema = z.object({
  index: catalogueIndexSchema,
  /** Rank by value deposited among the linked projects that show a figure; null without one. */
  rank: count.nullable(),
  /** The linked projects that show a figure: the scope of the rank. */
  withTvl: count,
  linked: count,
  floorUsd: z.number(),
  /** Lent out on Hyperliquid, US dollars, which the TVL leaves out (it is what was supplied minus this); null when the index gives none. */
  borrowedUsd: z.number().nullable(),
  /** The last day of `change7d`, 00:00 UTC; null when no stored day can be used. */
  change7dTo: daySchema.nullable(),
});

/** `peers`: the project beside the rows of one of its categories that show a TVL. */
export const projectPeersSchema = z.object({
  /** Of its categories, the one with the most rows that show a TVL; null without a category, or without a TVL of its own. */
  category: z.string().nullable(),
  /** The largest first, at most `PROJECTS_PEERS`; the project is always one of them (`self`). */
  rows: z.array(z.object({ rank: count, slug: z.string(), title: z.string(), logo: z.string().nullable(), hlTvl: z.number(), fees24h: z.number().nullable(), self: z.boolean() })),
  /** Rows of that category that show a TVL, and all its rows. */
  withFigure: count,
  total: count,
});

export const projectNeighboursSchema = z.object({
  /** The category the neighbours share with the row (its first, A to Z); null when the row has none. */
  category: z.string().nullable(),
  /** The most recently added rows of that category, this one excluded. */
  rows: z.array(z.object({ slug: z.string(), title: z.string(), logo: z.string().nullable(), addedDay: daySchema })),
  /** Rows of that category, this one excluded. */
  total: count,
});

export const projectPageSchema = z.object({
  asOf: z.object({ directoryAt: z.number().nullable(), indexAt: z.number().nullable() }),
  facts: blockSchema(projectFactsSchema),
  index: blockSchema(projectIndexSchema),
  neighbours: blockSchema(projectNeighboursSchema),
  peers: blockSchema(projectPeersSchema),
  history: blockSchema(projectHistorySchema),
});

export type IndexState = z.infer<typeof indexStateSchema>;
export type CatalogueIndex = z.infer<typeof catalogueIndexSchema>;
export type CatalogueRow = z.infer<typeof catalogueRowSchema>;
export type DirectorySort = z.infer<typeof directorySortSchema>;
export type DirectoryData = z.infer<typeof directoryDataSchema>;
export type DirectoryList = z.infer<typeof directoryListSchema>;
export type ProjectsDirectory = z.infer<typeof projectsDirectorySchema>;
export type ProjectFacts = z.infer<typeof projectFactsSchema>;
export type ProjectIndex = z.infer<typeof projectIndexSchema>;
export type DirectoryContacts = z.infer<typeof directoryContactsSchema>;
export type ProjectNeighbours = z.infer<typeof projectNeighboursSchema>;
export type ProjectPeers = z.infer<typeof projectPeersSchema>;
export type ProjectPage = z.infer<typeof projectPageSchema>;
