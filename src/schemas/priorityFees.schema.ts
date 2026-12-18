import { z } from 'zod';

/** `GET /priority-fees/overview` takes no parameter: the windows and list sizes are the server's, so every client sees the same page. */
export const priorityFeesOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});
