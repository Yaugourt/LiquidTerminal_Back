import { z } from 'zod';
import { text } from './project.schema';

/** A whole number given as text in the address, from 1 to `max`. */
const wholeNumber = (name: string, max = Number.MAX_SAFE_INTEGER) => {
  const refusal = max === Number.MAX_SAFE_INTEGER ? `${name} must be a positive number` : `${name} must be a number from 1 to ${max}`;
  return z.string(refusal).transform(val => parseInt(val)).pipe(z.number(refusal).int(refusal).positive(refusal).max(max, refusal));
};

export const categoryQuerySchema = z.object({
  page: wholeNumber('Page').optional().default(1),
  limit: wholeNumber('Limit', 1000).optional().default(10),
  sort: z.enum(['createdAt', 'name', 'updatedAt'], 'Sort must be createdAt, name or updatedAt').optional(),
  order: z.enum(['asc', 'desc'], 'Order must be asc or desc').optional(),
  search: text('Search').max(100, 'Search cannot exceed 100 characters').optional()
});

export const categoryCreateSchema = z.object({
  // Measured on the name as it is stored: the service checks it again once trimmed.
  name: text('Name')
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(100, 'Name cannot exceed 100 characters')
    .regex(/^[a-zA-Z0-9\s\-_]+$/, 'Name may only contain letters, digits, spaces, hyphens and underscores'),

  description: text('Description')
    .max(255, 'Description cannot exceed 255 characters')
    .trim()
    .optional()
}, 'Category data is required');

export const categoryUpdateSchema = categoryCreateSchema.partial();

/** The same as requests, for `validateRequest` and `validateGetRequest`. */
export const categoryListRequestSchema = z.object({ query: categoryQuerySchema });
export const categoryCreateRequestSchema = z.object({ body: categoryCreateSchema });
export const categoryUpdateRequestSchema = z.object({ body: categoryUpdateSchema });
