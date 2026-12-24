import { z } from 'zod';
import { HIP4_DEPLOYER_NAME_MAX_LENGTH } from '../constants/hip4';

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
