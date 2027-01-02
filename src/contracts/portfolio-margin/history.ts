import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /portfolio-margin/history?token=` answers: the samples of one reserve since the relay began keeping them,
 * one every 4 hours, with the caps of the documentation in units of the token. A sample is a reading at that instant,
 * not an average. Units as in `overview.ts`.
 */
export const pmHistoryPointSchema = z.object({
  /** The start of the 4 hour step, epoch milliseconds. */
  t: z.number().int(),
  utilization: z.number(),
  borrowRate: z.number(),
  supplyRate: z.number(),
  supplied: z.number(),
  borrowed: z.number(),
  oraclePx: z.number().nullable(),
});
export type PmHistoryPoint = z.infer<typeof pmHistoryPointSchema>;

export const pmHistorySchema = z.object({
  token: z.number().int(),
  name: z.string(),
  role: z.enum(['lent', 'collateral']),
  history: blockSchema(
    z.object({
      points: z.array(pmHistoryPointSchema),
      /** The global caps of the documentation, in units of the token; null where it gives none. */
      caps: z.object({ supply: z.number().nullable(), borrow: z.number().nullable() }),
      /** The rate curve of the documentation, for the lent reserves: the line where the rate starts to climb. */
      kink: z.number().nullable(),
    })
  ),
});
export type PmHistory = z.infer<typeof pmHistorySchema>;
