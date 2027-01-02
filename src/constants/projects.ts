/**
 * Sizes and times of the Projects section (`GET /projects/*`). Documented in `docs/DATA_BUDGET.md` (BK-R-95).
 */

/** The Overview answer is built at most this often: one count query set and one read of the index copy per period. */
export const PROJECTS_OVERVIEW_TTL_S = 300;

/** Redis key of the Overview answer. */
export const PROJECTS_OVERVIEW_CACHE_KEY = 'projects:overview:v4';

/** The most rows the "by value deposited" list carries: every linked project with a TVL today (28), with room. The page shows ten first. */
export const PROJECTS_OVERVIEW_BY_VALUE = 40;

/** Creation days the Overview lists, the newest first. */
export const PROJECTS_OVERVIEW_BATCHES = 8;
/** Creation days with the most rows, looked for over all of them: the largest may be older than the days listed. */
export const PROJECTS_OVERVIEW_LARGEST_BATCHES = 3;

/** An Overview or a catalogue built while the stored days could not be read is built again this soon; the directory is not read again for it. */
export const PROJECTS_RETRY_TTL_S = 30;

/** The rows of the directory, read once for the Overview and the catalogue together, at most this often. */
export const PROJECTS_DIRECTORY_TTL_S = 300;
export const PROJECTS_DIRECTORY_CACHE_KEY = 'projects:directory:v1';

/** A TVL under this many dollars is not shown (the index's small figures are noise for a directory). */
export const PROJECTS_TVL_FLOOR_USD = 1000;

/** The window of "Did deposits move, or only HYPE's price?", in days. */
export const PROJECTS_MOVES_DAYS = 30;
/** A project under this many dollars at the start of the window has no dot: a few thousand dollars in or out would read as a large change. */
export const PROJECTS_MOVES_FLOOR_USD = 100_000;
/** The daily reading of the TVL histories (BK-P-110): a look every hour, from 01:00 UTC, one series every two seconds. */
export const PROJECTS_MOVES_TICK_MS = 3_600_000;
export const PROJECTS_MOVES_FROM_HOUR_MS = 3_600_000;
export const PROJECTS_MOVES_SPACING_MS = 2_000;
export const PROJECTS_MOVES_LOCK = 'projects:moves:lock';
export const PROJECTS_MOVES_LOCK_TTL_S = 300;
/** One copy, replaced once a day; it outlives a source that is down for some days, dated. */
export const PROJECTS_MOVES_CACHE_KEY = 'projects:moves:v1';
export const PROJECTS_MOVES_COPY_TTL_S = 10 * 86_400;
/** The window ends 24 to 49 hours before now while the reading is on time: past three days it is stale. */
export const PROJECTS_MOVES_STALE_MS = 3 * 86_400_000;

/** The stored days (`project_tvl_day`, one new day a day) are read again at most this often, sooner while the table or HYPE's closes are missing. */
export const PROJECTS_HISTORY_TTL_S = 3_600;
export const PROJECTS_HISTORY_EMPTY_TTL_S = 300;
export const PROJECTS_HISTORY_CACHE_KEY = 'projects:history:v1';
export const PROJECTS_SERIES_CACHE_KEY = (slug: string) => `projects:series:v1:${slug}`;
/** Weeks of "Who is gaining value, week after week?", ending on the last stored day. */
export const PROJECTS_HISTORY_WEEKS = 12;
/** The statements of a history read run under this limit. */
export const PROJECTS_HISTORY_TIMEOUT_MS = 4_000;

/** The directory is read in pages of this many rows. */
export const PROJECTS_READ_PAGE = 500;

/** "Added in the last 30 days" window. */
export const PROJECTS_RECENT_WINDOW_MS = 30 * 24 * 3600 * 1000;

/** The catalogue (rows with their index figures) Directory and project pages read; rebuilt at most this often. */
export const PROJECTS_CATALOGUE_TTL_S = 300;
export const PROJECTS_CATALOGUE_CACHE_KEY = 'projects:catalogue:v5';

/** Rows per page of the Directory, and the sizes a client may ask for. */
export const PROJECTS_DIRECTORY_LIMITS = [25, 50, 100] as const;
export const PROJECTS_DIRECTORY_DEFAULT_LIMIT = 50;

/** Longest search a client may send. */
export const PROJECTS_SEARCH_MAX = 80;

/** Neighbours a project page gets from its category: the page shows ten beside its chart, five beside a short panel. */
export const PROJECTS_NEIGHBOURS = 10;

/** Rows of "How big is it next to its peers?": the largest of the category, the project itself always among them. */
export const PROJECTS_PEERS = 12;

/** Slugs the routes of the section use: a row never takes one of them. */
export const PROJECTS_RESERVED_SLUGS = ['overview', 'directory', 'public-goods'] as const;
