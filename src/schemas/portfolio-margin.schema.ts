import { z } from 'zod';

/** `GET /portfolio-margin/overview` takes no parameter: every client sees the same page. */
export const pmOverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /portfolio-margin/accounts?view=borrowers|suppliers&page=1`: one page of one view (pages count from 1). */
export const pmAccountsQuerySchema = z.object({
  view: z.enum(['borrowers', 'suppliers']).default('borrowers'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export type PmAccountsQuery = z.infer<typeof pmAccountsQuerySchema>;

export const pmAccountsGetSchema = z.object({
  query: pmAccountsQuerySchema,
  params: z.object({}),
});

/** `GET /portfolio-margin/history?token=0`: the index of a spot token whose reserve the section lists. */
export const pmHistoryQuerySchema = z.object({
  token: z.coerce.number().int().min(0).max(100_000),
});
export type PmHistoryQuery = z.infer<typeof pmHistoryQuerySchema>;

export const pmHistoryGetSchema = z.object({
  query: pmHistoryQuerySchema,
  params: z.object({}),
});
