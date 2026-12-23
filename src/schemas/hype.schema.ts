import { z } from 'zod';

/** The four pages of `/hype` take no parameter: every window is in the answer, so every client sees the same page. */
export const hypePageGetSchema = z.object({ query: z.object({}), params: z.object({}) });
