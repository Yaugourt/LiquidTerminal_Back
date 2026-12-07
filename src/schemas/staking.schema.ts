import { z } from 'zod';

/**
 * Schémas GET spécifiques pour les routes de staking
 */

// Schéma pour les validateurs avec sortBy
export const validatorsGetSchema = z.object({
  query: z.object({
    sortBy: z.enum(['stake', 'apr']).optional().default('stake')
  }),
  params: z.object({})
});

// Schéma pour les validations avec pagination
export const validationsGetSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).max(200).optional().default(50)
  }),
  params: z.object({})
});

// Schéma pour les trending validators avec sortBy
export const trendingValidatorsGetSchema = z.object({
  query: z.object({
    sortBy: z.enum(['stake', 'apr']).optional().default('stake')
  }),
  params: z.object({})
});

// Schéma pour GET /staking/holders (page >= 1, limit 1..1000; entiers uniquement)
export const stakedHoldersGetSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).max(1000).optional().default(20)
  }),
  params: z.object({})
});

// Schéma pour GET /staking/holders/top (limit 1..100)
export const topHoldersGetSchema = z.object({
  query: z.object({
    limit: z.coerce.number().int().min(1).max(100).optional().default(10)
  }),
  params: z.object({})
});
