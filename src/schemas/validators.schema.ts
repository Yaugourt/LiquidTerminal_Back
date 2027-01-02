import { z } from 'zod';

/** The four pages take no parameter: every client sees the same answer. */
export const validatorsPageGetSchema = z.object({ query: z.object({}), params: z.object({}) });

/** A stored history: no parameter, and one that is given is refused. */
export const validatorsHistoryGetSchema = z.object({ query: z.strictObject({}), params: z.object({}) });

/** One address (a validator's or a signer's), or none for the largest validator. Repeated: a 400. */
export const validatorQuerySchema = z.object({
  address: z
    .string()
    .trim()
    .regex(/^0x[0-9a-fA-F]{40}$/, 'Not an address')
    .transform((value) => value.toLowerCase())
    .optional(),
});
export const validatorGetSchema = z.object({ query: validatorQuerySchema, params: z.object({}) });
