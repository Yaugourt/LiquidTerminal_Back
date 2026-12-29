import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /hip4/odds-moves` answers inside the standard `{ success: true, data }` envelope: the outcomes whose odds
 * moved the most over 24 hours and over 7 days, from our hourly record of the mids. Odds are the mid price of an
 * outcome's first side, 0 to 1; times are epoch milliseconds, the start of a UTC hour.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const odds = z.number().min(0).max(1);

export const hip4OddsLineSchema = z.object({
  outcomeId: count,
  marketKind: z.enum(['question', 'outcome']),
  marketId: count,
  /** The market's title: the question's, or the outcome's own. */
  title: z.string(),
  /** The outcome's name within its question; null when the outcome is the market. */
  name: z.string().nullable(),
  /** The name of the side the odds are of, when it is not "Yes". */
  side: z.string().nullable(),
  first: odds,
  last: odds,
  /** One value per hour from `from` to `to`, null when the hour has no quoted reading. */
  values: z.array(odds.nullable()),
});
export type Hip4OddsLine = z.infer<typeof hip4OddsLineSchema>;

export const hip4OddsWindowSchema = z.object({
  /** False while the record is younger than the window: then no line is given. */
  ready: z.boolean(),
  from: time,
  to: time,
  /** Open outcomes that had a quote at both ends, those the lines were picked from. */
  compared: count,
  /** The largest move first; an outcome that moved under one point is never a line. */
  lines: z.array(hip4OddsLineSchema),
});
export type Hip4OddsWindow = z.infer<typeof hip4OddsWindowSchema>;

export const hip4OddsDataSchema = z.object({
  /** The first hour of the record; null when it holds nothing. */
  since: time.nullable(),
  windows: z.object({ '24h': hip4OddsWindowSchema, '7d': hip4OddsWindowSchema }),
});
export type Hip4OddsData = z.infer<typeof hip4OddsDataSchema>;

export const hip4OddsMovesSchema = z.object({ block: blockSchema(hip4OddsDataSchema) });
export type Hip4OddsMovesAnswer = z.infer<typeof hip4OddsMovesSchema>;

const mover = z.object({ outcomeId: count, first: z.number(), last: z.number(), points: z.array(z.tuple([time, z.number()])) });
const copyWindow = z.object({ to: time, compared: count, movers: z.array(mover) });

/** What Redis keeps of one read of the table. */
export const hip4OddsCopySchema = z.object({
  computedAt: time,
  sinceMs: time.nullable(),
  /** The last read behind the newest rows. */
  lastAt: time.nullable(),
  windows: z.object({ '24h': copyWindow, '7d': copyWindow }),
});
export type Hip4OddsCopy = z.infer<typeof hip4OddsCopySchema>;
