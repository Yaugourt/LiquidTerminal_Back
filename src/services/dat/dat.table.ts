import { z } from 'zod';
import { asOfFromSchema, costSchema, daySchema, documentSchema, precisionSchema } from '../../contracts/dat/overview';

/* The schema of the table kept by hand (`src/constants/dat.statements.ts`). A row without its document, its days or its sentence is refused. */

/** `YYYY-MM-DD` that exists in the calendar. */
const realDay = daySchema.refine((day) => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day);
}, 'not a day of the calendar');

const rowSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]+$/),
    companyId: z.string(),
    asOf: realDay,
    asOfFrom: asOfFromSchema,
    publishedOn: realDay,
    hype: z.number().int().positive(),
    precision: precisionSchema,
    roundedTo: z.number().int().positive(),
    withLiquidStaking: z.boolean(),
    /** The figure as the document writes it: `sentence` must contain it. */
    figure: z.string().min(1),
    sentence: z.string().min(1),
    sentenceIs: z.enum(['sentence', 'tableLine']),
    place: z.string().min(1),
    document: documentSchema,
    cost: costSchema.nullable(),
    heldAs: z.string().min(1).nullable(),
    note: z.string().min(1).nullable(),
  })
  .refine((row) => row.sentence.includes(row.figure), 'the sentence does not carry the figure')
  .refine((row) => (row.precision === 'exact') === (row.roundedTo === 1), 'only an exact figure is known to the unit')
  .refine((row) => row.hype % row.roundedTo === 0, 'the figure is finer than its rounding')
  .refine((row) => row.publishedOn >= row.asOf, 'published before its as-of day')
  .refine((row) => row.cost === null || row.cost.perHypeUsd !== null || row.cost.totalUsd !== null, 'an empty cost is null');
export type StatementRow = z.infer<typeof rowSchema>;

export const datTableSchema = z
  .strictObject({
    checkedOn: realDay,
    companies: z.array(z.strictObject({ id: z.string(), name: z.string().min(1), ticker: z.string().min(1) })).min(1),
    statements: z.array(rowSchema).min(1),
  })
  .superRefine(({ companies, statements, checkedOn }, ctx) => {
    const issue = (message: string): void => void ctx.addIssue({ code: 'custom', message });
    if (new Set(statements.map(({ id }) => id)).size !== statements.length) issue('two statements have the same id');
    if (new Set(companies.map(({ id }) => id)).size !== companies.length) issue('two companies have the same id');
    for (const { id } of companies) if (!statements.some(({ companyId }) => companyId === id)) issue(`company ${id} has no statement`);
    for (const { id, companyId, publishedOn } of statements) {
      if (!companies.some((company) => company.id === companyId)) issue(`statement ${id}: unknown company`);
      if (publishedOn > checkedOn) issue(`statement ${id}: published after the last check of the table`);
    }
  });
export type DatTable = z.infer<typeof datTableSchema>;
