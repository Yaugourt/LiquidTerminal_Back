import { z } from 'zod';
import { marketRowSchema } from './market-rows';
import { perpsReasonsSchema } from './status';

/**
 * What `GET /perps/markets` answers inside the standard `{ success: true, data }`
 * envelope. All times are epoch milliseconds.
 *
 * - `seq`: id of the snapshot the rows come from, growing with every new one.
 *   `GET /perps/overview` built from the same snapshot carries the same `seq`.
 * - `updatedAt`: when the backend built the snapshot.
 * - `readAt`: when the oldest input was read upstream, never the build time.
 *   Null when that time is unknown. The screens print "read hh:mm" from it.
 * - `status`: `ok`, `stale` (an input is older than three times its cadence) or
 *   `partial` (an input has no copy: the rows are those of the others, see
 *   `reasons`). No copy at all is not an answer: it is a 503.
 * - `capsReadAt` and `categoriesReadAt`: when the open interest caps and the
 *   categories of the rows were read. They are not part of `readAt` and
 *   `status`, which tell about the prices: a cap or a category moves by an act
 *   of a deployer, not by the minute. Null when there is no such copy, and then
 *   the cap fields (`capUsd`, `capUsedPct`, `atCap`) are null on every row and
 *   the category of a HIP-3 row is null.
 */
export const marketsResponseSchema = z.object({
  updatedAt: z.number().int(),
  seq: z.number().int(),
  readAt: z.number().int().nullable(),
  capsReadAt: z.number().int().nullable(),
  categoriesReadAt: z.number().int().nullable(),
  status: z.enum(['ok', 'stale', 'partial']),
  reasons: perpsReasonsSchema,
  /** Every tradable market (those the filters keep), natives first, then HIP-3, in universe order. */
  rows: z.array(marketRowSchema),
});
export type MarketsResponse = z.infer<typeof marketsResponseSchema>;
