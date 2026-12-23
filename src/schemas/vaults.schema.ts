import { z } from 'zod';
import { TABLE_DEFAULT_LIMIT, TABLE_MAX_LIMIT, TABLE_MAX_PAGE } from '../constants/vaults';
import { vaultWindowSchema } from '../contracts/vaults/shared';
import { AGE_KEYS, SIZE_KEYS, TABLE_SORTS } from '../contracts/vaults/user-vaults';

/** `GET /vaults/overview` takes no parameter: every client sees the same page. */
export const vaultsPageGetSchema = z.object({ query: z.object({}), params: z.object({}) });

export const vaultsHlpQuerySchema = z.object({ positions: z.literal('all').optional() });
export const vaultsHlpGetSchema = z.object({ query: vaultsHlpQuerySchema, params: z.object({}) });

const whole = (max: number, fallback: number) =>
  z
    .string()
    .regex(/^[1-9]\d{0,3}$/)
    .transform(Number)
    .pipe(z.number().int().max(max))
    .default(fallback);
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');
const vaultAddress = z
  .string()
  .trim()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'Not an address')
  .transform((value) => value.toLowerCase());

/** Every parameter is an enumeration, a bounded number, an address or a short text; one repeated is a 400. */
export const userVaultsQuerySchema = z.object({
  page: whole(TABLE_MAX_PAGE, 1),
  limit: whole(TABLE_MAX_LIMIT, TABLE_DEFAULT_LIMIT),
  window: vaultWindowSchema.default('month'),
  sort: z.enum(TABLE_SORTS).default('value'),
  order: z.enum(['asc', 'desc']).default('desc'),
  /** Part of a name, or of a vault or leader address. */
  q: z.string().trim().max(64).default(''),
  size: z.enum(SIZE_KEYS).optional(),
  age: z.enum(AGE_KEYS).optional(),
  /** Known for the vaults read one by one: the others match neither. */
  deposits: z.enum(['on', 'off']).optional(),
  /** Only the vaults read one by one. */
  read: flag,
  /** Adds the closed vaults to the table. */
  closed: flag,
  leader: vaultAddress.optional(),
});
export type UserVaultsQuery = z.infer<typeof userVaultsQuerySchema>;
export const userVaultsGetSchema = z.object({ query: userVaultsQuerySchema, params: z.object({}) });

export const vaultQuerySchema = z.object({ address: vaultAddress });
export const vaultGetSchema = z.object({ query: vaultQuerySchema, params: z.object({}) });
