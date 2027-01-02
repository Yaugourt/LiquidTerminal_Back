import { HIP4_CONTEXTS_STALE_AFTER_MS, HIP4_MARKETS_STALE_AFTER_MS, HIP4_TEMPLATES_STALE_AFTER_MS } from '../../constants/hip4';
import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { missingPart, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import type { Hip4Digest } from './hip4.digest';

/*
 * The inputs of the HIP-4 blocks, as `Part`s: the market list copy, the contexts, the template registry and the rows
 * the parser could not read, each with its state, its read time and its reasons. Shared by every route of the section so
 * that two routes never say two things about the same copy. Pure: no I/O, no clock but the one given.
 */

/** What every route's blocks are made from: the copies of one reading, each null when there is none. */
export interface Hip4BlockInput {
  /** The market list copy; null when there is none. */
  copy: Hip4MarketsCopy | null;
  /** The digest of that copy and of the contexts; null exactly when `copy` is. */
  digest: Hip4Digest | null;
  /** When the spot poller's copy of the contexts was written; null when it holds no outcome context. */
  contextsAt: number | null;
  now: number;
}

/** An input of a block, from its state, its read time, its reasons and where it came from. */
export const gate = (status: Part['status'], readAt: number | null, reasons: string[], source: Part['source']): Part => ({ status, readAt, source, reasons });

/** The market list as an input of every block: `unavailable` without it, `stale` past three of its minutes. */
export function marketsPart(copy: Hip4MarketsCopy | null, now: number): Part {
  if (!copy) return missingPart(HIP4_REASON.MARKETS_NO_COPY);
  const status = ageStatus(copy.readAt, now, HIP4_MARKETS_STALE_AFTER_MS);
  return gate(status, copy.readAt, status === 'stale' ? [HIP4_REASON.MARKETS_STALE] : [], ['hyperliquid']);
}

/** Rows of the list this version could not read, as an optional input: `partial` when there are some (the counts are lower bounds). */
export function rowsPart(copy: Hip4MarketsCopy | null): Part[] {
  return copy && copy.unreadRows > 0 ? [gate('partial', copy.readAt, [HIP4_REASON.ROWS_UNREAD], ['hyperliquid'])] : [];
}

/** The outcome contexts of the spot poller's copy as an input: missing, stale, partial (an outcome has none yet) or fine. */
export function contextsPart(contextsAt: number | null, digest: Hip4Digest | null, now: number): Part {
  if (contextsAt === null) return missingPart(HIP4_REASON.CONTEXTS_NO_COPY);
  const status = ageStatus(contextsAt, now, HIP4_CONTEXTS_STALE_AFTER_MS);
  if (status === 'stale') return gate('stale', contextsAt, [HIP4_REASON.CONTEXTS_STALE], ['hyperliquid']);
  if (digest && digest.totals.marketsWithoutContext > 0) return gate('partial', contextsAt, [HIP4_REASON.CONTEXTS_PARTIAL], ['hyperliquid']);
  return gate('ok', contextsAt, [], ['hyperliquid']);
}

/**
 * The template registry as an optional input (titles need it): missing or stale. Undated: it is read once an hour, and
 * dating a block by it would show a list read a minute ago as up to an hour old. `asOf.templatesAt` gives its time,
 * and a market's rules, which are written from it, carry it too.
 */
export function templatesPart(copy: Hip4MarketsCopy | null, now: number): Part[] {
  if (!copy) return [];
  if (!copy.templates) return [missingPart(HIP4_REASON.TEMPLATES_NO_COPY)];
  const status = ageStatus(copy.templates.readAt, now, HIP4_TEMPLATES_STALE_AFTER_MS);
  return [{ ...gate(status, copy.templates.readAt, status === 'stale' ? [HIP4_REASON.TEMPLATES_STALE] : [], ['hyperliquid']), undated: true }];
}
