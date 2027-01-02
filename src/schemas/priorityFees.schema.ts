import { z } from 'zod';

/** `GET /priority-fees/overview` takes no parameter: the windows and list sizes are the server's, so every client sees the same page. */
export const priorityFeesOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /priority-fees/payers/daily` takes no parameter either. */
export const priorityFeesPayersGetSchema = priorityFeesOverviewGetSchema;

/** `GET /priority-fees/gossip/daily`: no parameter. */
export const priorityFeesGossipDaysGetSchema = priorityFeesOverviewGetSchema;
