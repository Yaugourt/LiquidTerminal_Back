import { z } from 'zod';

/** `GET /hip3/overview` takes no parameter: the thresholds and the lists are the server's, so every client sees the same page. */
export const hip3OverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});
