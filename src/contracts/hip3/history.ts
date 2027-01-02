import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * Contract of the HIP-3 history: the daily volume and open interest of the section and of each DEX, worked out from
 * our own hourly table (`perp_market_hourly`, written every 5 minutes by the Perpetuals sampler). The Zod schemas are
 * the source of truth, the types are inferred from them.
 *
 * What a day stands for (stated in `definition`, pinned by tests):
 * - a UTC day is read at the row labelled with its LAST hour (23:00), the last good sample of that hour, taken at about
 *   23:55: its open interest is the open interest at that moment, and its volume is the market's ROLLING 24 h volume at
 *   that moment (a 24 h window ending five minutes before midnight), never a sum of hourly rows, which would count the
 *   same trade 24 times;
 * - a day whose last-hour row is missing is missing (`null`): not 0, not the figure of the hour before or of the day
 *   before. The day in progress is the one exception, flagged `incomplete`: it shows the latest hour the table has;
 * - days before the first one the table holds are `null` and are NOT missing (nothing was recorded yet), days after it
 *   with no row are `null` and ARE missing (`coverage.missing`);
 * - `markets` says how many markets had a row that day, so a chart can say "N of M markets".
 *
 * Units: dollars for money, a fraction for `last7VsPrev7` (0.12 is +12 %), `YYYY-MM-DD` UTC dates for days, epoch
 * milliseconds for times. Absence is `null`, never 0; a true zero stays 0.
 */

/** The ranges a history request may name: 7, 30 or 90 complete UTC days before today, or every day the table holds (at most 400). */
export const hip3HistoryRangeSchema = z.enum(['7d', '30d', '90d', 'all']);
export type Hip3HistoryRange = z.infer<typeof hip3HistoryRangeSchema>;

const nullableNumber = z.number().nullable();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const nullableCount = z.number().int().nullable();

/**
 * What a view of the scheduler holds: the table's facts, one array per DEX aligned on `days`, with nothing worked out
 * from the market snapshot. `nowMs` is the moment it was computed: the last of `days` is the UTC day of it.
 */
export const hip3HistoryViewSchema = z.object({
  range: hip3HistoryRangeSchema,
  nowMs: z.number().int(),
  /** Oldest first, the last one is the day in progress. */
  days: z.array(day),
  /** First UTC day any HIP-3 market has a row in the table; null when the table holds none. */
  tableFirstDay: day.nullable(),
  /** The hour of the day in progress the figures of that day were read at, epoch ms; null when that day has no row yet. */
  todayAsOfMs: z.number().int().nullable(),
  /** One entry per DEX the table holds rows of, in the spelling it stores. */
  series: z.array(
    z.object({
      dex: z.string(),
      volumeUsd: z.array(nullableNumber),
      oiUsd: z.array(nullableNumber),
      /** Markets with a figure that day (open interest or volume); null for a day with no row. */
      markets: z.array(nullableCount),
    })
  ),
});
export type Hip3HistoryView = z.infer<typeof hip3HistoryViewSchema>;

/** A day and its volume, a day and its open interest. */
const volumeDay = z.object({ day, volumeUsd: z.number() });
const oiDay = z.object({ day, oiUsd: z.number() });

/**
 * The headline figures of a series, over the COMPLETE days only (a day in progress is never in a total: it is a
 * window that has not closed). A day with no figure is out of every mean and total and counted in `coverage`.
 */
export const hip3HistoryFiguresSchema = z.object({
  volume: z.object({
    /** Sum of the daily volumes of the complete days that have one; null when none has. */
    totalUsd: nullableNumber,
    /** `totalUsd` over `daysPresent`; null when none has a figure. */
    dailyMeanUsd: nullableNumber,
    /** Complete days of the range, and how many of them have a figure. */
    daysInRange: z.number().int(),
    daysPresent: z.number().int(),
    /** The latest complete day with a figure. */
    lastDay: volumeDay.nullable(),
    peakDay: volumeDay.nullable(),
    /** The last 7 complete days against the 7 before, as a fraction. Null unless all of those 14 days have a figure and the earlier 7 add up to more than 0. */
    last7VsPrev7: nullableNumber,
    /** The latest complete day with a volume above 0 (a halted DEX stops having one), and how many complete days had one. */
    lastTradedDay: day.nullable(),
    daysWithVolume: z.number().int(),
  }),
  openInterest: z.object({
    lastDay: oiDay.nullable(),
    peakDay: oiDay.nullable(),
  }),
});
export type Hip3HistoryFigures = z.infer<typeof hip3HistoryFiguresSchema>;

/**
 * One series: arrays aligned on the answer's `days` (same length), or EMPTY arrays when no day of the range has a
 * figure for it (a halted DEX the sampler never saw: `reason` says so, there are no zeros to draw).
 */
export const hip3HistorySeriesSchema = z.object({
  volumeUsd: z.array(nullableNumber),
  oiUsd: z.array(nullableNumber),
  /** Markets with a figure that day; null for a day with no row. Compare with `marketsLive` of a DEX for "N of M". */
  markets: z.array(nullableCount),
  coverage: z.object({
    /** First and last day (the day in progress included) that has a figure in this answer. */
    firstDay: day.nullable(),
    lastDay: day.nullable(),
    /** Days with a figure, the day in progress included. */
    present: z.number().int(),
    /** Complete days after `firstDay` that have no figure: gaps in the record, never filled in. A halted DEX is counted up to its last day with a figure only (it has no row once it halts: that is not a gap). */
    missing: z.number().int(),
  }),
  figures: hip3HistoryFiguresSchema,
  /** Why the series is empty, or null: `HIP3_HISTORY_DEX_NO_ROWS`. */
  reason: z.string().nullable(),
});
export type Hip3HistorySeries = z.infer<typeof hip3HistorySeriesSchema>;

/** A DEX's series with who it is. `marketsLive` is today's count of tradable markets, the "M" of a day's "N of M" (a past day may have had fewer). */
export const hip3HistoryDexSeriesSchema = hip3HistorySeriesSchema.extend({
  dex: z.string(),
  /** Null when the market snapshot cannot say. */
  status: z.enum(['active', 'halted']).nullable(),
  marketsLive: nullableCount,
});
export type Hip3HistoryDexSeries = z.infer<typeof hip3HistoryDexSeriesSchema>;

/** What the figures of a day are and how they are read. Fixed words: a reader can print them. */
export const hip3HistoryDefinitionSchema = z.object({
  day: z.literal('utc'),
  /** The hour label whose row stands for a complete day. */
  standingHour: z.literal(23),
  volume: z.literal('rolling-24h-at-day-end'),
  openInterest: z.literal('at-day-end'),
});

const historyBase = z.object({
  range: hip3HistoryRangeSchema,
  definition: hip3HistoryDefinitionSchema,
  /** Oldest first. A series' arrays have one entry per day here. */
  days: z.array(day),
  /** The day in progress and the table hour its figures were read at (null when it has no row yet); null when the range does not reach it. */
  incomplete: z.object({ day, asOfMs: z.number().int().nullable() }).nullable(),
  coverage: z.object({
    /** First UTC day any HIP-3 market has a row in the table: when the record starts. Null when the table holds none. */
    tableFirstDay: day.nullable(),
    /**
     * Complete days after the first one that has a row for ANY DEX and have none for every DEX: gaps in the record
     * (the sampler did not run, or its last hour of the day is missing). Never a DEX's own days off: a halted DEX has
     * no row once it halts, which is not a gap.
     */
    missingDays: z.number().int(),
  }),
});

/** The history of the section: the sum of the DEX and each DEX of the registry, active first, then halted. */
export const hip3HistoryDataSchema = historyBase.extend({
  /** The sum over the DEX listed below, day by day. `markets` is the sum of theirs. */
  total: hip3HistorySeriesSchema,
  dexes: z.array(hip3HistoryDexSeriesSchema),
});
export type Hip3HistoryData = z.infer<typeof hip3HistoryDataSchema>;

/** The history of one DEX. */
export const hip3DexHistoryDataSchema = historyBase.extend({ series: hip3HistoryDexSeriesSchema });
export type Hip3DexHistoryData = z.infer<typeof hip3DexHistoryDataSchema>;

/** What `GET /hip3/history?range=` answers inside the standard `{ success: true, data }` envelope. */
export const hip3HistorySchema = z.object({
  /** When the view the answer is made from was computed, epoch ms. */
  updatedAt: z.number().int(),
  range: hip3HistoryRangeSchema,
  history: blockSchema(hip3HistoryDataSchema),
});
export type Hip3History = z.infer<typeof hip3HistorySchema>;

/** What `GET /hip3/dexs/:dex/history?range=` answers: a slice of the same view, the DEX in the spelling of the registry. */
export const hip3DexHistorySchema = z.object({
  updatedAt: z.number().int(),
  range: hip3HistoryRangeSchema,
  dex: z.string(),
  history: blockSchema(hip3DexHistoryDataSchema),
});
export type Hip3DexHistory = z.infer<typeof hip3DexHistorySchema>;
