import { z } from 'zod';
import { historyRangeSchema } from '../contracts/stable/shared';

export const stablePageGetSchema = z.object({ query: z.object({}), params: z.object({}) });

/** A stored history: no parameter, and one that is given is refused. */
export const stableHistoryGetSchema = z.object({ query: z.strictObject({}), params: z.object({}) });

/** `history`: the range of the series of the closes; the figures of every window are always given. */
export const stablePegQuerySchema = z.object({ history: historyRangeSchema.default('14d') });
export const stablePegGetSchema = z.object({ query: stablePegQuerySchema, params: z.object({}) });

/** A name of 1 to 16 letters and digits, in any case; which one it is, the service says. */
export const stablecoinQuerySchema = stablePegQuerySchema.extend({ symbol: z.string().regex(/^[A-Za-z0-9]{1,16}$/) });
export const stablecoinGetSchema = z.object({ query: stablecoinQuerySchema, params: z.object({}) });
