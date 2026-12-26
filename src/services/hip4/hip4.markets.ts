import { z } from 'zod';
import { HIP4_DELEGATION_MAX_HOLDERS, HIP4_DELEGATION_MAX_PERMISSIONS } from '../../constants/hip4';
import type { Hip4Delegation, Hip4Deployer, Hip4Outcome, Hip4Question, Hip4Template } from '../../contracts/hip4/markets';

/*
 * Hyperliquid's `outcomeMeta` and `outcomeTemplates` answers as the section's copy. Pure: no I/O. An answer that is
 * not a market list at all is refused (the loop then keeps its last copy); a row that cannot be read is left out and
 * counted, never guessed.
 */

const id = z.number().int().min(0);

/** The outcome as Hyperliquid lists it; fields the section does not read are dropped. */
const listedOutcomeSchema = z.object({
  outcome: id,
  name: z.string(),
  description: z.string().optional(),
  sideSpecs: z.array(z.object({ name: z.string().optional() })).optional(),
  venue: z.string().optional(),
  deployerFeeScale: z.string().optional(),
});

const listedQuestionSchema = z.object({
  question: id,
  name: z.string(),
  description: z.string().optional(),
  fallbackOutcome: id.nullish(),
  namedOutcomes: z.array(id).optional(),
  settledNamedOutcomes: z.array(id).optional(),
});

const listedDeployerSchema = z.object({ deployer: z.string().min(1), venue: z.string().min(1), subDeployers: z.unknown().optional() });

/** `[permission, [address, ...]]`: what one entry of `subDeployers` is. */
const listedDelegationSchema = z.tuple([z.string().min(1), z.array(z.string().min(1))]);

const listedTemplateSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().optional(),
  keywords: z.array(z.tuple([z.string(), z.string()])).optional(),
});

/** A fee scale is a decimal string (`"1.0"`); anything else is no scale. */
function feeScaleOf(text: string | undefined): number | null {
  if (text === undefined || text.trim() === '') return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * What a deployer delegated, from its `subDeployers`: a list of `[permission, addresses]` pairs. Addresses are
 * lower-cased, deduplicated and sorted, a permission listed twice is merged. Undefined (not known) when the field is
 * absent, is not that shape in any entry, or holds more than the copy keeps: a half-read list would show a permission
 * as held by nobody when it was only unreadable.
 */
export function parseSubDeployers(raw: unknown): Hip4Delegation[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const holders = new Map<string, Set<string>>();
  for (const row of raw) {
    const parsed = listedDelegationSchema.safeParse(row);
    if (!parsed.success) return undefined;
    const [permission, addresses] = parsed.data;
    const held = holders.get(permission) ?? new Set<string>();
    for (const address of addresses) held.add(address.toLowerCase());
    if (held.size > HIP4_DELEGATION_MAX_HOLDERS) return undefined;
    holders.set(permission, held);
  }
  if (holders.size > HIP4_DELEGATION_MAX_PERMISSIONS) return undefined;
  return [...holders].map(([permission, held]) => ({ permission, holders: [...held].sort() }));
}

/** The market list of one `outcomeMeta` answer. */
export interface ParsedOutcomeMeta {
  outcomes: Hip4Outcome[];
  questions: Hip4Question[];
  deployers: Hip4Deployer[];
  /** Rows of the three lists this version could not read, and left out. */
  unreadRows: number;
}

/**
 * Reads the answer of `outcomeMeta`. Throws when it is not a market list: not an object, a list missing, or no
 * outcome at all (an empty list proves nothing about the markets, so the copy in use stands). A row that is not in the
 * shape is counted in `unreadRows`; a second row with an id already read is dropped, the first stands.
 */
export function parseOutcomeMeta(raw: unknown): ParsedOutcomeMeta {
  if (typeof raw !== 'object' || raw === null) throw new Error('outcomeMeta answered something that is not an object');
  const { outcomes: rawOutcomes, questions: rawQuestions, deployers: rawDeployers } = raw as Record<string, unknown>;
  if (!Array.isArray(rawOutcomes) || !Array.isArray(rawQuestions) || !Array.isArray(rawDeployers)) throw new Error('outcomeMeta answered a shape without its three lists');

  let unreadRows = 0;
  const outcomes = new Map<number, Hip4Outcome>();
  for (const row of rawOutcomes) {
    const parsed = listedOutcomeSchema.safeParse(row);
    if (!parsed.success) {
      unreadRows += 1;
      continue;
    }
    const entry = parsed.data;
    if (outcomes.has(entry.outcome)) continue;
    outcomes.set(entry.outcome, {
      id: entry.outcome,
      name: entry.name,
      description: entry.description ?? '',
      sides: (entry.sideSpecs ?? []).map((side) => side.name ?? ''),
      venue: entry.venue && entry.venue.trim() !== '' ? entry.venue.trim() : null,
      feeScale: feeScaleOf(entry.deployerFeeScale),
    });
  }
  if (outcomes.size === 0) throw new Error('outcomeMeta listed no outcome');

  const questions = new Map<number, Hip4Question>();
  for (const row of rawQuestions) {
    const parsed = listedQuestionSchema.safeParse(row);
    if (!parsed.success) {
      unreadRows += 1;
      continue;
    }
    const entry = parsed.data;
    if (questions.has(entry.question)) continue;
    questions.set(entry.question, {
      id: entry.question,
      name: entry.name,
      description: entry.description ?? '',
      fallback: entry.fallbackOutcome ?? null,
      named: entry.namedOutcomes ?? [],
      settledNamed: entry.settledNamedOutcomes ?? [],
    });
  }

  const deployers: Hip4Deployer[] = [];
  for (const row of rawDeployers) {
    const parsed = listedDeployerSchema.safeParse(row);
    if (!parsed.success) {
      unreadRows += 1;
      continue;
    }
    const delegations = parseSubDeployers(parsed.data.subDeployers);
    deployers.push({ venue: parsed.data.venue.trim(), address: parsed.data.deployer, ...(delegations ? { delegations } : {}) });
  }

  return { outcomes: [...outcomes.values()], questions: [...questions.values()], deployers, unreadRows };
}

/**
 * Reads the answer of `outcomeTemplates`: a list of entries, each with its id, title format and rules format. An
 * entry that cannot be read is left out. Throws when the answer is not a list or holds no readable entry (no registry
 * is not a registry: the one in use stands).
 */
export function parseOutcomeTemplates(raw: unknown): Hip4Template[] {
  if (!Array.isArray(raw)) throw new Error('outcomeTemplates answered something that is not a list');
  const templates: Hip4Template[] = [];
  for (const row of raw) {
    const parsed = listedTemplateSchema.safeParse(row);
    if (parsed.success) templates.push({ id: parsed.data.id, name: parsed.data.name, description: parsed.data.description ?? '', keywords: parsed.data.keywords ?? [] });
  }
  if (templates.length === 0) throw new Error('outcomeTemplates listed no readable template');
  return templates;
}
