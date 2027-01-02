import { z } from 'zod';

// The messages below are shown to the person who fills the form: each names its field in plain words and stands on its own.

export const text = (name: string) => z.string({ error: ({ input }) => (input === undefined ? `${name} is required` : `${name} must be text`) });

/** A web address that fits its column. url() alone accepts javascript: and data:, hence the https check. */
const httpsUrl = (name: string) => text(name)
  .max(255, `${name} URL cannot exceed 255 characters`)
  .url(`${name} URL must be valid`)
  .regex(/^https:\/\//i, `${name} URL must be an https address`);

const CATEGORY_LIST = 'Categories must be a list of category numbers';

// Base project schema: what a moderator may set, within the size of each column.
export const projectBaseSchema = z.object({
  title: text('Title')
    .min(3, 'Title must be at least 3 characters')
    .max(100, 'Title cannot exceed 100 characters'),
  desc: text('Description')
    .min(10, 'Description must be at least 10 characters')
    .max(255, 'Description cannot exceed 255 characters'),
  logo: httpsUrl('Logo'),
  banner: httpsUrl('Banner').optional(),
  token: text('Token').max(255, 'Token cannot exceed 255 characters').optional(),
  twitter: httpsUrl('Twitter').optional(),
  discord: httpsUrl('Discord').optional(),
  telegram: httpsUrl('Telegram').optional(),
  website: httpsUrl('Website').optional(),
  defillamaSlug: text('DefiLlama slug')
    .max(120, 'DefiLlama slug cannot exceed 120 characters')
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'DefiLlama slug may only contain lowercase letters, digits and hyphens')
    .optional(),
  categoryIds: z.array(z.number(CATEGORY_LIST).int(CATEGORY_LIST).positive(CATEGORY_LIST), CATEGORY_LIST).optional()
}, 'Project data is required');

/** The creation form of the site sends an empty text for a link the project does not have. */
const blankIsAbsent = <T extends z.ZodType>(link: T) => z.preprocess((value) => (value === '' ? undefined : value), link);

// The two schemas below name the parts of a request, as `validateRequest` wants them; the service is handed the body alone and reads `.shape.body`.

// Create project schema
export const createProjectSchema = z.object({
  body: projectBaseSchema.extend({
    twitter: blankIsAbsent(projectBaseSchema.shape.twitter),
    discord: blankIsAbsent(projectBaseSchema.shape.discord),
    telegram: blankIsAbsent(projectBaseSchema.shape.telegram),
    website: blankIsAbsent(projectBaseSchema.shape.website)
  }),
  params: z.object({}),
  query: z.object({})
});

// Update project schema
export const updateProjectSchema = z.object({
  // Unknown keys are dropped: without the check, a body of unknown keys alone would answer 200 and change nothing.
  body: projectBaseSchema.partial().refine((fields) => Object.keys(fields).length > 0, 'No field to update'),
  params: z.object({
    id: z.string().transform(val => parseInt(val))
  }),
  query: z.object({})
});

// Project query schema
export const projectQuerySchema = z.object({
  page: z.string().transform(val => parseInt(val)).pipe(z.number().int().positive()).optional().default(1),
  limit: z.string().transform(val => parseInt(val)).pipe(z.number().int().positive()).optional().default(10),
  sort: z.enum(['createdAt', 'title', 'updatedAt']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  search: z.string().max(100, 'Terme de recherche trop long').optional(),
  categoryIds: z.union([
    z.array(z.number().int().positive()),
    z.string().transform(val => val.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id)))
  ]).optional()
});

// Base category schema
const categoryBaseSchema = z.object({
  name: z.string()
    .min(3, 'Name must be at least 3 characters')
    .max(100, 'Name cannot exceed 100 characters'),
  description: z.string()
    .max(255, 'Description cannot exceed 255 characters')
    .optional()
});

// Create category schema
export const createCategorySchema = z.object({
  body: categoryBaseSchema,
  params: z.object({}),
  query: z.object({})
});

// Update category schema
export const updateCategorySchema = z.object({
  body: categoryBaseSchema.partial(),
  params: z.object({
    id: z.string().transform(val => parseInt(val))
  }),
  query: z.object({})
});

// Category query schema
export const categoryQuerySchema = z.object({
  params: z.object({}),
  body: z.object({}),
  query: z.object({
    search: z.string().optional(),
    page: z.string().transform(val => parseInt(val)).optional(),
    limit: z.string().transform(val => parseInt(val)).optional(),
    sort: z.enum(['name', 'createdAt', 'updatedAt']).optional(),
    order: z.enum(['asc', 'desc']).optional()
  })
});

/** Next to a file, the multipart form gives an empty object or nothing; a text must be an https address. */
const imageBesideFile = (name: string) => {
  const refusal = `${name} URL must be an https address`;
  return z.union([z.object({}), z.string().regex(/^https:\/\//i, refusal)], refusal).optional();
};

// Create project schema, with files: the address of a stored file is put in the body after this check.
export const projectCreateWithUploadSchema = z.object({
  body: projectBaseSchema.extend({
    title: text('Title')
      .min(3, 'Title must be at least 3 characters')
      .max(255, 'Title cannot exceed 255 characters')
      .trim()
      .regex(/^[a-zA-Z0-9\s\-_.,!?]+$/, 'Title may only contain letters, digits, spaces and - _ . , ! ?'),
    // The limits of the other routes, on the text as it was typed: a multipart form sends each line break as two characters.
    desc: text('Description')
      .transform((typed) => typed.replace(/\r\n/g, '\n').trim())
      .pipe(projectBaseSchema.shape.desc),
    logo: imageBesideFile('Logo'),
    banner: imageBesideFile('Banner')
  }),
  params: z.object({}),
  query: z.object({})
});

// Schéma de validation pour l'assignation de catégories
export const projectCategoriesUpdateSchema = z.object({
  categoryIds: z.array(z.number().int().positive())
});

/** The same as a request, for `validateRequest`. */
export const projectCategoriesRequestSchema = z.object({ body: projectCategoriesUpdateSchema });
