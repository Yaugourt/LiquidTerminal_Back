import { z } from 'zod';

/** GET /admin/callers?hours=1..360 (default 24)&routes=1..500 (default 100) */
export const callersQuerySchema = z.object({
  query: z.object({
    hours: z.coerce.number().int().min(1).max(360).optional(),
    routes: z.coerce.number().int().min(1).max(500).optional(),
  }),
  params: z.object({}),
});
