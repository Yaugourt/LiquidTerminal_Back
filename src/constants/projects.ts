/**
 * Sizes and times of the Projects section (`GET /projects/*`). Documented in `docs/DATA_BUDGET.md` (BK-R-95).
 */

/** The Overview answer is built at most this often: one count query set and one read of the index copy per period. */
export const PROJECTS_OVERVIEW_TTL_S = 300;

/** Redis key of the Overview answer. */
export const PROJECTS_OVERVIEW_CACHE_KEY = 'projects:overview:v1';

/** Rows of the "by value deposited" list. */
export const PROJECTS_OVERVIEW_BY_VALUE = 10;

/** Creation days the Overview lists, the newest first. */
export const PROJECTS_OVERVIEW_BATCHES = 8;

/** A TVL under this many dollars is not shown (the index's small figures are noise for a directory). */
export const PROJECTS_TVL_FLOOR_USD = 1000;

/** The directory is read in pages of this many rows. */
export const PROJECTS_READ_PAGE = 500;

/** "Added in the last 30 days" window. */
export const PROJECTS_RECENT_WINDOW_MS = 30 * 24 * 3600 * 1000;

/** The catalogue (rows with their index figures) Directory and project pages read; rebuilt at most this often. */
export const PROJECTS_CATALOGUE_TTL_S = 300;
export const PROJECTS_CATALOGUE_CACHE_KEY = 'projects:catalogue:v1';

/** Rows per page of the Directory, and the sizes a client may ask for. */
export const PROJECTS_DIRECTORY_LIMITS = [25, 50, 100] as const;
export const PROJECTS_DIRECTORY_DEFAULT_LIMIT = 50;

/** Longest search a client may send. */
export const PROJECTS_SEARCH_MAX = 80;

/** Neighbours a project page shows from its category. */
export const PROJECTS_NEIGHBOURS = 5;

/** Slugs the routes of the section use: a row never takes one of them. */
export const PROJECTS_RESERVED_SLUGS = ['overview', 'directory', 'public-goods'] as const;
