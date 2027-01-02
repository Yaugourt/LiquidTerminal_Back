import { z } from 'zod';

/** `GET /dat/overview` takes no parameter. */
export const datOverviewGetSchema = z.object({ query: z.object({}), params: z.object({}) });
