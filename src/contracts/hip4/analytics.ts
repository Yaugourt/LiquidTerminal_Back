import { z } from 'zod';
import { hip4ActivityMeasuresSchema } from './activity';

/**
 * The copy a view of the scheduler keeps of one series of the provider's `/hip4/analytics` (`hip4:analytics:v1:1d` and
 * `:1h`): the complete buckets only, the oldest first. A day and an hour are UTC and named by their first instant.
 */
export const hip4BucketSchema = hip4ActivityMeasuresSchema.extend({ at: z.number().int() });
export type Hip4Bucket = z.infer<typeof hip4BucketSchema>;

export const hip4SeriesSchema = z.object({
  /** When the read began, epoch ms: the bucket in progress at that moment is not in the series. */
  readAtMs: z.number().int(),
  buckets: z.array(hip4BucketSchema),
  /** Rows of the provider left out: malformed, or one of several that give different figures for one bucket. */
  dropped: z.number().int().min(0),
});
export type Hip4Series = z.infer<typeof hip4SeriesSchema>;
