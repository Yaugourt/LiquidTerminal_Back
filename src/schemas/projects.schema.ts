import { z } from 'zod';

/** `GET /projects/overview` takes no parameter: every client sees the same page. */
export const projectsOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /projects/directory`: search, one category, data attached, sort and page. Every one is optional. */
export const projectsDirectoryQuerySchema = z.object({
  q: z.string().trim().max(80).optional().default(''),
  category: z.string().trim().min(1).max(100).optional(),
  data: z.enum(['all', 'index', 'none']).optional().default('all'),
  sort: z.enum(['name', 'added', 'category', 'tvl']).optional().default('name'),
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  limit: z.coerce.number().int().refine((value) => value === 25 || value === 50 || value === 100, 'limit is 25, 50 or 100').optional().default(50),
});

export const projectsDirectoryGetSchema = z.object({
  query: projectsDirectoryQuerySchema,
  params: z.object({}),
});

/** `GET /projects/:slug`: a slug as the catalogue writes it. */
export const projectsPageGetSchema = z.object({
  query: z.object({}),
  params: z.object({ slug: z.string().min(1).max(160).regex(/^[a-z0-9-]+$/i) }),
});
