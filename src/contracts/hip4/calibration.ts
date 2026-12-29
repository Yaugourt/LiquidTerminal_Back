import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /hip4/calibration`: the settled HIP-4 outcomes grouped by the odds of their first side (Yes) one hour before the
 * close, against how often that side came true. The two sides of an outcome are one question. Times are epoch ms, odds and
 * shares are fractions (0.7 is 70 %).
 *
 * Behind `HIP4_CALIBRATION_ENABLED` (off by default: the odds are a paid read). Off, the block is `unavailable` with
 * `HIP4_CALIBRATION_REASON.OFF` and nothing is read.
 */
export const HIP4_CALIBRATION_REASON = {
  /** The switch is off: nothing is collected. */
  OFF: 'HIP4_CALIBRATION_OFF',
  /** The switch is on and no outcome is read yet. */
  WAITING: 'HIP4_CALIBRATION_WAITING',
  /** Outcomes are still to be read: the figures are of those read so far. */
  FILLING: 'HIP4_CALIBRATION_FILLING',
  /** Outcomes are waiting and nothing was read for two days. */
  STALE: 'HIP4_CALIBRATION_STALE',
  /** The data source's answers were refused several times in a row: the paid read has stopped, until the key is deleted. */
  UNREADABLE: 'HIP4_CALIBRATION_UNREADABLE',
} as const;

const count = z.number().int().min(0);

export const hip4CalibrationBucketSchema = z.object({
  /** Odds from (included) to (excluded, except the last). */
  from: z.number(),
  to: z.number(),
  questions: count,
  /** How many of them came true. */
  cameTrue: count,
  /** The mean of their odds; null without a question. */
  meanOdds: z.number().nullable(),
});
export type Hip4CalibrationBucket = z.infer<typeof hip4CalibrationBucketSchema>;

export const hip4CalibrationDataSchema = z.object({
  /** The odds are those of the last trade at most `lookbackMs` before `markMs` before the close. */
  markMs: count,
  lookbackMs: count,
  /** A group with fewer questions is not a firm point. */
  minPerPoint: count,
  /** Questions with odds: the sum of the groups. */
  questions: count,
  buckets: z.array(hip4CalibrationBucketSchema),
  /** The closing times of the questions counted; null without one. */
  closes: z.object({ from: z.number().int(), to: z.number().int() }).nullable(),
  /** Settled outcomes that are in no group, and why. */
  left: z.object({
    /** No trade near that moment. */
    noTrade: count,
    /** The answer of the data source was refused, or the reads failed three times. */
    unread: count,
    /** Settled between Yes and No. */
    fraction: count,
    noClosingTime: count,
    /** Already settled at that moment. */
    settledBefore: count,
  }),
  /** Outcomes still to be read. */
  pending: count,
});
export type Hip4CalibrationData = z.infer<typeof hip4CalibrationDataSchema>;

export const hip4CalibrationSchema = z.object({ block: blockSchema(hip4CalibrationDataSchema) });
export type Hip4Calibration = z.infer<typeof hip4CalibrationSchema>;
