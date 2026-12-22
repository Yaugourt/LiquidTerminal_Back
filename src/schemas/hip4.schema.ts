import { z } from 'zod';
import { HIP4_DEPLOYER_NAME_MAX_LENGTH, HIP4_FILLS_LIMIT_MAX } from '../constants/hip4';

/** `GET /hip4/overview` takes no parameter: the lists and their sizes are the server's, so every client sees the same page. */
export const hip4OverviewGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/** `GET /hip4/deployers` takes no parameter: every client sees the same table. */
export const hip4DeployersGetSchema = z.object({
  query: z.object({}),
  params: z.object({}),
});

/**
 * `GET /hip4/deployers/:venue`: the name of a deployer, as the registry spells it or in another case. At most
 * `HIP4_DEPLOYER_NAME_MAX_LENGTH` letters, digits, `_` or `-`, so a longer or stranger name is refused (400) before
 * anything is read; the service then checks it against the registry (404 when it is not an entry or `protocol`).
 */
export const hip4DeployerParamsSchema = z.object({
  venue: z
    .string()
    .trim()
    .min(1)
    .max(HIP4_DEPLOYER_NAME_MAX_LENGTH)
    .regex(/^[A-Za-z0-9_-]+$/),
});
export type Hip4DeployerParams = z.infer<typeof hip4DeployerParamsSchema>;

export const hip4DeployerGetSchema = z.object({
  query: z.object({}),
  params: hip4DeployerParamsSchema,
});

/**
 * `GET /hip4/fills?market=&deployer=&min=&kind=&limit=`, every parameter optional and at most once (a repeated one is a
 * 400). `market` is `question:<id>` or `outcome:<id>`, `deployer` a name of the shape of `:venue`, `min` a notional in
 * USDC, `kind` `trade` (the default) or `all`, `limit` 1 to `HIP4_FILLS_LIMIT_MAX` (the default). Shape only: the
 * service checks the market and the deployer against the market list.
 */
export const hip4FillsQuerySchema = z.object({
  market: z
    .string()
    .regex(/^(question|outcome):\d{1,9}$/)
    .transform((value) => {
      const [kind, id] = value.split(':');
      return { kind: kind as 'question' | 'outcome', id: Number(id) };
    })
    .optional(),
  deployer: hip4DeployerParamsSchema.shape.venue.optional(),
  min: z
    .string()
    .regex(/^\d{1,9}(\.\d{1,6})?$/)
    .transform(Number)
    .optional(),
  kind: z.enum(['trade', 'all']).optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(HIP4_FILLS_LIMIT_MAX))
    .optional(),
});

export const hip4FillsGetSchema = z.object({
  query: hip4FillsQuerySchema,
  params: z.object({}),
});
