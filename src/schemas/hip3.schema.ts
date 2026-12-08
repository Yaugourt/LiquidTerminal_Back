import { z } from 'zod';
import { HIP3_REGISTRATIONS_MAX_PAGE } from '../constants/hip3';
import { registrationWindowSchema, registrationsQueryStatusSchema } from '../contracts/hip3/registrations';

/** `GET /hip3/overview` takes no parameter: the thresholds and the lists are the server's, so every client sees the same page. */
export const hip3OverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** A HIP-3 DEX code as Hyperliquid writes it (`xyz`, `km`), or the literal `none`: checked against the registry by the handler. */
const dexCode = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * Query of `GET /hip3/registrations`. Every parameter is an enumeration, a DEX code checked against the registry
 * (404 when unknown) or a page number of at most `HIP3_REGISTRATIONS_MAX_PAGE`, so no value invents a key or a
 * range. A parameter repeated (`?status=ok&status=failed`) is refused.
 */
export const hip3RegistrationsQuerySchema = z.object({
  status: registrationsQueryStatusSchema.default('all'),
  dex: dexCode.optional(),
  window: registrationWindowSchema.default('all'),
  page: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().int().max(HIP3_REGISTRATIONS_MAX_PAGE))
    .default(1),
});
export type Hip3RegistrationsQuery = z.infer<typeof hip3RegistrationsQuerySchema>;

export const hip3RegistrationsGetSchema = z.object({
  query: hip3RegistrationsQuerySchema,
  params: z.object({}),
});
