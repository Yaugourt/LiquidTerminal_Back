import { createHash } from 'node:crypto';
import type { BuilderName, BuilderRow, Reasoned } from '../../contracts/builder-codes/rows';
import type { Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { BUILDER_CODES_DEFAULT_WITHHELD, BUILDER_CODES_SAME_MINUTE_MS, BUILDER_CODES_STALE_AFTER_MS } from '../../constants/builder-codes';
import { BUILDER_CODES_REASON } from '../../contracts/builder-codes/status';
import type { Stamped, TopRow } from './builder-codes.inputs';

/*
 * Pieces shared by the Builder codes routes: a builder's name and row, the inputs as `Part`s, the figures that carry
 * their reason. Pure: no I/O, no clock but the one given.
 */

/** The digest a code is matched on against the withheld list: SHA-256 hex of the trimmed code in upper case. */
export const codeDigest = (code: string): string => createHash('sha256').update(code.trim().toUpperCase()).digest('hex');

/**
 * The digests of the registered codes the site does not display: those of `BUILDER_CODES_WITHHELD_NAMES` (codes in
 * clear, comma separated, any case) when it is set, even empty; otherwise the default digests of
 * `BUILDER_CODES_DEFAULT_WITHHELD`.
 */
export function withheldNames(raw: string | undefined = process.env.BUILDER_CODES_WITHHELD_NAMES): ReadonlySet<string> {
  if (raw === undefined) return new Set(BUILDER_CODES_DEFAULT_WITHHELD);
  return new Set(
    raw
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      .map(codeDigest)
  );
}

/** The name the data source gives a builder (its registered code), or none; a withheld code is not passed on. */
export function nameOf(raw: unknown, withheld: ReadonlySet<string>): BuilderName {
  const text = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  if (text === null) return { text: null, source: null, withheld: false };
  if (withheld.has(codeDigest(text))) return { text: null, source: null, withheld: true };
  return { text, source: 'code', withheld: false };
}

/** A row of the data source's ranking as the section serves it. Addresses are lower case. */
export function rowOf(raw: TopRow, withheld: ReadonlySet<string>): BuilderRow {
  return {
    address: raw.builder.toLowerCase(),
    name: nameOf(raw.builderName, withheld),
    builderFees: raw.totalBuilderFees,
    volume: raw.totalVolume,
    totalFees: raw.totalFees,
    fills: raw.fillCount,
    users: raw.uniqueUsers,
    markets: raw.uniqueCoins,
  };
}

export const given = (value: number): Reasoned => ({ value, reason: null });
export const withheldBecause = (reason: string): Reasoned => ({ value: null, reason });

/** A change from the data source, in percent, as a fraction; null with its reason when the source gives none. */
export const changeOf = (pct: number | null | undefined): Reasoned => (pct === null || pct === undefined ? withheldBecause(BUILDER_CODES_REASON.NO_PREVIOUS_PERIOD) : given(pct / 100));

/** A part of a whole, or the reason it is not given. */
export const shareOf = (part: number, whole: number): Reasoned => (whole > 0 ? given(part / whole) : withheldBecause(BUILDER_CODES_REASON.ZERO_TOTAL));

/** True when two reads may be compared in one figure: made within the same minute. */
export const sameMinute = (a: number, b: number): boolean => Math.abs(a - b) <= BUILDER_CODES_SAME_MINUTE_MS;

/** A read of the data indexer as an input of a block: `unavailable` without it, `stale` past three minutes. */
export function inputPart(input: Stamped<unknown> | null, now: number, reasons: { missing: string; stale: string }): Part {
  if (!input) return { status: 'unavailable', readAt: null, source: [], reasons: [reasons.missing] };
  const status = ageStatus(input.readAt, now, BUILDER_CODES_STALE_AFTER_MS);
  return { status, readAt: input.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [reasons.stale] : [] };
}

export const STATS_REASONS = { missing: BUILDER_CODES_REASON.STATS_NOT_READ, stale: BUILDER_CODES_REASON.STATS_STALE };
export const RANKING_REASONS = { missing: BUILDER_CODES_REASON.RANKING_NOT_READ, stale: BUILDER_CODES_REASON.RANKING_STALE };
