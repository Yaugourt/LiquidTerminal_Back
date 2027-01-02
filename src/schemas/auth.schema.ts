import { z } from 'zod';

// Schéma pour la validation des données de connexion
export const loginSchema = z.object({
  privyUserId: z.string().min(1, 'Privy User ID is required'),
  name: z.string().min(1, 'Name is required').max(100, 'Name must be less than 100 characters'),
  referrerName: z.string().optional(),
}).strict();

// Schéma pour la validation des paramètres de route
export const userParamsSchema = z.object({
  privyUserId: z.string().min(1, 'Privy User ID is required'),
}).strict();

// ========== ADMIN SCHEMAS ==========

// Schéma pour la mise à jour d'un utilisateur par admin
export const adminUserUpdateSchema = z.object({
  name: z.string().min(1, 'Name must be non-empty').max(100, 'Name must be less than 100 characters').optional(),
  email: z.string().email('Invalid email format').nullable().optional(),
  role: z.enum(['USER', 'MODERATOR', 'ADMIN']).optional(),
  verified: z.boolean().optional(),
}).strict().refine(data => Object.keys(data).length > 0, {
  message: 'At least one field must be provided for update'
});
