import { HIP4_PROTOCOL } from '../../constants/hip4';
import type { Hip4SettledRow } from '../../contracts/hip4/settled';
import { asUtcIso, formatPriceBinaryTitle } from '../../utils/hip4-enrichment.util';
import { parseDescriptionFields, priceBucketOutcomeName, priceBucketQuestionTitle, renderTemplateTitle, type Hip4TemplateIndex } from '../../utils/hip4-market-names.util';
import { isResidualOutcomeName } from '../../utils/hip4-resolution.util';
import { categoryOf, closingOf } from './hip4.digest';
import { resultOf, withDelay } from './hip4.settled-book';

/*
 * What the two sources of results say, read: Hyperliquid's `settledOutcome`, the data provider's settlement rows and the
 * provider's market rows that name them. Pure: no I/O, no clock. What cannot be read is null or left out, never guessed.
 */

/** What an outcome was settled to and, when the source gives it, on which price. */
export interface Hip4Settlement {
  fraction: number;
  price: number | null;
}

const object = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** A number sent as a number or as text; null otherwise. */
function numberOf(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const fractionOf = (value: unknown): number | null => {
  const fraction = numberOf(value);
  return fraction !== null && fraction >= 0 && fraction <= 1 ? fraction : null;
};

/** The price of `price:62.1927`; null for `template` and anything else. */
function priceOf(details: unknown): number | null {
  if (typeof details !== 'string' || !details.startsWith('price:')) return null;
  return numberOf(details.slice('price:'.length));
}

/**
 * The answer of Hyperliquid's `settledOutcome`: null when the outcome is not settled (Hyperliquid answers `null`), else
 * what it was settled to. Throws on an answer that is neither, or that is about another outcome.
 */
export function readHip4SettledOutcome(answer: unknown, outcomeId: number): Hip4Settlement | null {
  if (answer === null) return null;
  const body = object(answer);
  const spec = object(body?.spec);
  const fraction = fractionOf(body?.settleFraction);
  if (!body || !spec || spec.outcome !== outcomeId || fraction === null) throw new Error('settledOutcome: an answer that cannot be read');
  return { fraction, price: priceOf(body.details) };
}

/** One settlement row of the data provider (it holds about three of a result). */
export interface Hip4ProviderRow extends Hip4Settlement {
  outcomeId: number;
  /** The provider's instant. */
  at: number;
  height: number;
  nonce: number;
  /** A market title when the row carries one that is a title; null when it carries none, its coin or a token symbol. */
  title: string | null;
}

/** A `question_name` that is the name of a market: not the coin of the outcome, not a single token symbol. */
function titleIn(row: Record<string, unknown>): string | null {
  const name = typeof row.question_name === 'string' ? row.question_name.trim() : '';
  if (!name || name === row.coin) return null;
  return /\s/.test(name) && /\p{L}/u.test(name) ? name : null;
}

function providerRow(value: unknown): Hip4ProviderRow | null {
  const row = object(value);
  if (!row) return null;
  const outcomeId = row.outcome_id;
  const fraction = fractionOf(row.settle_fraction);
  const time = typeof row.settled_at === 'string' ? row.settled_at : typeof row.block_time === 'string' ? row.block_time : null;
  const at = time === null ? NaN : Date.parse(asUtcIso(time) ?? '');
  if (typeof outcomeId !== 'number' || !Number.isInteger(outcomeId) || outcomeId < 0 || fraction === null || !Number.isFinite(at)) return null;
  return {
    outcomeId,
    fraction,
    price: numberOf(row.settled_px) ?? priceOf(row.details),
    at,
    height: numberOf(row.block_height) ?? 0,
    nonce: numberOf(row.nonce) ?? 0,
    title: titleIn(row),
  };
}

/** The LAST row of each outcome, by instant, then block, then nonce: that one is the settlement. */
export function lastPerOutcome(rows: readonly Hip4ProviderRow[]): Hip4ProviderRow[] {
  const last = new Map<number, Hip4ProviderRow>();
  for (const row of rows) {
    const held = last.get(row.outcomeId);
    if (!held || (row.at - held.at || row.height - held.height || row.nonce - held.nonce) > 0) last.set(row.outcomeId, row);
  }
  return [...last.values()];
}

/**
 * A page of the provider's settlements: one row per outcome (the last), and how many rows the page held (the offset of
 * the next one). Throws when the answer is not a list.
 */
export function readHip4SettlementPage(payload: unknown): { rows: Hip4ProviderRow[]; held: number } {
  if (!Array.isArray(payload)) throw new Error('settlements: not a list');
  return { rows: lastPerOutcome(payload.map(providerRow).filter((row): row is Hip4ProviderRow => row !== null)), held: payload.length };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `… on Dec 7 at 6:00 AM UTC?` and `… at Dec 7, 6:00 AM UTC`, the two forms of the recurring titles. */
const TITLE_TIMES = [/ on ([A-Z][a-z]{2}) (\d+) at (\d+):(\d+) (AM|PM) UTC\?$/, / at ([A-Z][a-z]{2}) (\d+), (\d+):(\d+) (AM|PM) UTC$/];
const HALF_YEAR_MS = 183 * 24 * 60 * 60 * 1000;

/**
 * The closing time written in the title of a recurring market, in the year of its settlement (the year before when that
 * would put the closing half a year after it). Null when the title does not end in one of the two forms, or when the
 * date does not exist.
 */
export function closingInTitle(title: string, settledAt: number): number | null {
  for (const pattern of TITLE_TIMES) {
    const match = pattern.exec(title);
    if (!match) continue;
    const month = MONTHS.indexOf(match[1]);
    const [day, hour, minute] = [Number(match[2]), Number(match[3]), Number(match[4])];
    if (month < 0 || hour < 1 || hour > 12 || minute > 59) return null;
    const at = (year: number): number | null => {
      const time = Date.UTC(year, month, day, (hour % 12) + (match[5] === 'PM' ? 12 : 0), minute);
      return new Date(time).getUTCDate() === day ? time : null;
    };
    const year = new Date(settledAt).getUTCFullYear();
    const closes = at(year);
    return closes !== null && closes - settledAt > HALF_YEAR_MS ? at(year - 1) : closes;
  }
  return null;
}

/** What names a result: the fields of a row that say which market it was. */
export type Hip4ResultIdentity = Pick<Hip4SettledRow, 'market' | 'title' | 'outcomeName' | 'category' | 'deployer' | 'closesAt' | 'closesKey'>;

/**
 * A result of the provider's list as the store holds it. Without a market seen listed (`known`), it is one of the
 * protocol's recurring markets, which is what the list holds: its title is the row's when the row has one, its closing
 * time the one written in that title.
 */
export function providerResult(row: Hip4ProviderRow, known: (Hip4ResultIdentity & { before: Hip4SettledRow['before'] }) | null = null): Hip4SettledRow {
  const closesAt = row.title === null ? null : closingInTitle(row.title, row.at);
  const identity: Hip4ResultIdentity = known ?? {
    market: { kind: 'outcome', id: row.outcomeId },
    title: row.title,
    outcomeName: null,
    category: 'recurring',
    deployer: HIP4_PROTOCOL,
    closesAt,
    closesKey: closesAt === null ? null : 'expiry',
  };
  return withDelay({
    outcomeId: row.outcomeId,
    market: identity.market,
    title: identity.title,
    outcomeName: identity.outcomeName,
    category: identity.category,
    deployer: identity.deployer,
    result: resultOf(row.fraction),
    detail: row.price === null ? 'none' : 'price',
    settlementPrice: row.price,
    closesAt: identity.closesAt,
    closesKey: identity.closesKey,
    settledAt: row.at,
    settledAtSource: 'provider',
    uncertaintyMs: 0,
    delayMs: null,
    before: known?.before ?? null,
  });
}

/** What a row of the provider's market list says of an outcome: who it is, or that it is the unnamed fallback of its question. */
export type Hip4ProviderMarket = { outcomeId: number; fallback: true } | { outcomeId: number; fallback: false; identity: Hip4ResultIdentity };

/**
 * A row of the provider's `/hip4/markets`: the recurring price markets are titled from their own description (which
 * carries their closing time), a market of a builder from its template. Null for a row that names nothing.
 */
export function readHip4ProviderMarket(value: unknown, templates: Hip4TemplateIndex): Hip4ProviderMarket | null {
  const row = object(value);
  const outcomeId = row?.outcome_id;
  if (!row || typeof outcomeId !== 'number' || !Number.isInteger(outcomeId) || outcomeId < 0) return null;
  const text = (field: string): string => (typeof row[field] === 'string' ? (row[field] as string).trim() : '');
  const description = text('description');
  const name = text('name');
  const questionId = typeof row.question_id === 'number' && Number.isInteger(row.question_id) ? row.question_id : null;
  if (questionId !== null && (description === 'other' || isResidualOutcomeName(name))) return { outcomeId, fallback: true };

  const questionRules = text('question_description');
  const fields = parseDescriptionFields(description);
  // The provider's `venue` is empty or wrong for part of the builders' markets, so it is never read: a template's market
  // has a builder this row does not name, and only the protocol's own recurring markets have a class without a template.
  const recurring = !name.toLowerCase().startsWith('template:') && (fields.class !== undefined || parseDescriptionFields(questionRules).class !== undefined);
  const who = recurring ? { category: 'recurring' as const, deployer: HIP4_PROTOCOL } : { category: categoryOf(name), deployer: null };
  const named = (identity: Omit<Hip4ResultIdentity, 'category' | 'deployer'>): Hip4ProviderMarket => ({ outcomeId, fallback: false, identity: { ...identity, ...who } });

  const bucket = questionId === null ? null : priceBucketOutcomeName(questionRules, description);
  if (questionId !== null && bucket !== null) {
    return named({ market: { kind: 'question', id: questionId }, title: priceBucketQuestionTitle(questionRules), outcomeName: bucket, ...closingOf(questionRules) });
  }
  const target = Number(fields.targetPrice);
  const binary = fields.class === 'priceBinary' && fields.underlying && fields.targetPrice !== undefined && Number.isFinite(target) ? formatPriceBinaryTitle(fields.underlying, target, fields.expiry) : null;
  const title = binary ?? renderTemplateTitle(name, description, templates);
  if (title === null) return null;
  return named({ market: { kind: 'outcome', id: outcomeId }, title, outcomeName: null, ...closingOf(description) });
}
