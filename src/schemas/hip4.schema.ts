import { z } from 'zod';

/** `GET /hip4/overview` takes no parameter: the lists and their sizes are the server's, so every client sees the same page. */
export const hip4OverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});
