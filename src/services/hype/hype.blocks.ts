import type { HypeInput } from '../../constants/hype';
import { HYPE_REASON, type HypeBlock, type HypePage, type HypeSource, type HypeStatus } from '../../contracts/hype/status';
import { INCOME_FEEDS, isFeedStale, isStale, type Copy, type IncomeCopy, type IncomeFeed } from './hype.inputs';
import { DAY_MS, dayOf } from './hype.days';

/** The fee counter ticks once a day, so the last day it closes may be the one before yesterday. */
const INCOME_GRACE_DAYS = 2;

/** An input as a block sees it: when it was read, whether it is past its limit, or why there is none. */
export interface Part {
  present: boolean;
  /** Read times known (an input can have several, or none). */
  times: number[];
  stale: boolean;
  source: HypeSource[];
  reasons: string[];
}

const SOURCES: Record<Exclude<HypeInput, 'income'>, HypeSource[]> = {
  spot: ['hyperliquid'],
  token: ['hyperliquid'],
  fund: ['hyperliquid'],
  system: ['hyperliquid'],
  validators: ['hyperliquid'],
  delegations: ['hyperliquid'],
  candles: ['hyperliquid'],
  ledger: ['hyperliquid'],
  holders: ['explorer'],
  fundDays: ['liquidterminal'],
  fundToday: ['hyperliquid'],
  launch: ['explorer', 'hyperliquid'],
};
const MISSING: Record<HypeInput, string> = {
  spot: HYPE_REASON.SPOT_NO_DATA,
  token: HYPE_REASON.TOKEN_NO_DATA,
  fund: HYPE_REASON.FUND_NO_DATA,
  system: HYPE_REASON.SYSTEM_NO_DATA,
  validators: HYPE_REASON.VALIDATORS_NO_DATA,
  delegations: HYPE_REASON.DELEGATIONS_NO_DATA,
  candles: HYPE_REASON.CANDLES_NO_DATA,
  ledger: HYPE_REASON.LEDGER_NO_DATA,
  income: HYPE_REASON.INCOME_NO_DATA,
  holders: HYPE_REASON.HOLDERS_NO_DATA,
  fundDays: HYPE_REASON.FUND_DAYS_NO_DATA,
  fundToday: HYPE_REASON.FUND_TODAY_NO_DATA,
  launch: HYPE_REASON.LAUNCH_NO_DATA,
};

export const FEED_SOURCE: Record<IncomeFeed, HypeSource> = { perpSpot: 'explorer', hip1: 'explorer', hip3: 'hypedexer', hip4: 'hypedexer', priority: 'hypedexer', reserve: 'hyperliquid' };

const missing = (input: HypeInput): Part => ({ present: false, times: [], stale: false, source: [], reasons: [MISSING[input]] });

export function partOf(input: Exclude<HypeInput, 'income'>, copy: Copy<unknown> | null, now: number): Part {
  if (!copy) return missing(input);
  const stale = isStale(input, copy.readAt, now);
  return { present: true, times: [copy.readAt], stale, source: SOURCES[input], reasons: stale ? [HYPE_REASON.COPY_STALE] : [] };
}

/** The income's own lists each have a read time: the block carries the oldest and the newest of them. */
export function incomePart(copy: Copy<IncomeCopy> | null, now: number): Part {
  const read = copy ? INCOME_FEEDS.filter((feed) => copy.data[feed] !== null) : [];
  if (!copy || !copy.data.perpSpot) return missing('income');
  const lastDay = Object.keys(copy.data.perpSpot.rows).sort().pop() ?? '';
  const behind = lastDay < dayOf(now - INCOME_GRACE_DAYS * DAY_MS);
  const old = read.some((feed) => isFeedStale(feed, copy.data[feed]!.readAt, now));
  const stale = old || behind;
  return {
    present: true,
    times: read.map((feed) => copy.data[feed]!.readAt).filter((at): at is number => at !== null),
    stale,
    source: [...new Set(read.map((feed) => FEED_SOURCE[feed]))],
    reasons: [
      ...(old ? [HYPE_REASON.COPY_STALE] : []),
      ...(behind ? [HYPE_REASON.INCOME_BEHIND] : []),
      ...(read.length < INCOME_FEEDS.length ? [HYPE_REASON.INCOME_ORIGIN_NOT_READ] : []),
      ...(copy.data.hip3?.cut ? [HYPE_REASON.INCOME_HIP3_MAY_BE_CUT] : []),
      ...(copy.data.hip1 && copy.data.hip1.readAt === null ? [HYPE_REASON.INCOME_HIP1_READ_TIME_UNKNOWN] : []),
    ],
  };
}

const unique = <T>(values: T[]): T[] => [...new Set(values)];

/**
 * A block from its inputs. One of `needs` missing: `unavailable`. One of `likes` missing, or a gap the builder reports
 * through `flag`: `partial`. An input past its limit: `stale`, whatever else is missing. `note` adds a reason that does not
 * change the status. A builder that returns null is `unavailable` for the reasons it gave through `because`, else for `ifNull`.
 */
export function makeBlock<T>(needs: Part[], likes: Part[], build: (tell: { flag: (reason: string) => void; note: (reason: string) => void; because: (reason: string) => void; source: (source: HypeSource) => void }) => T | null, ifNull: string = HYPE_REASON.FUND_DAYS_NO_DATA): HypeBlock<T> {
  const none = (reasons: string[]): HypeBlock<T> => ({ status: 'unavailable', readAt: null, readTo: null, source: [], reasons: unique(reasons), data: null });
  const absent = needs.filter((part) => !part.present);
  if (absent.length > 0) return none(absent.flatMap((part) => part.reasons));
  const flags: string[] = [];
  const notes: string[] = [];
  const causes: string[] = [];
  const sources: HypeSource[] = [];
  const data = build({ flag: (reason) => flags.push(reason), note: (reason) => notes.push(reason), because: (reason) => causes.push(reason), source: (source) => sources.push(source) });
  if (data === null) return none(causes.length > 0 ? causes : [ifNull]);
  const used = [...needs, ...likes].filter((part) => part.present);
  const times = used.flatMap((part) => part.times);
  let status: HypeStatus = 'ok';
  if (used.length < needs.length + likes.length || flags.length > 0) status = 'partial';
  if (used.some((part) => part.stale)) status = 'stale';
  return {
    status,
    readAt: times.length ? Math.min(...times) : null,
    readTo: times.length ? Math.max(...times) : null,
    source: unique([...used.flatMap((part) => part.source), ...sources]),
    reasons: unique([...needs, ...likes].flatMap((part) => part.reasons).concat(flags, notes)),
    data,
  };
}

/** The state of the page from its blocks. */
export function pageOf(blocks: Record<string, HypeBlock<unknown>>): HypePage {
  const entries = Object.entries(blocks);
  const named = (status: HypeStatus): string[] => entries.filter(([, block]) => block.status === status).map(([name]) => name);
  let oldest: [string, number] | null = null;
  let newest: number | null = null;
  for (const [name, { readAt, readTo }] of entries) {
    if (readAt !== null && (oldest === null || readAt < oldest[1])) oldest = [name, readAt];
    if (readTo !== null && (newest === null || readTo > newest)) newest = readTo;
  }
  const staleBlocks = named('stale');
  return {
    oldestReadAt: oldest?.[1] ?? null,
    oldestBlock: oldest?.[0] ?? null,
    newestReadAt: newest,
    stale: staleBlocks.length > 0,
    staleBlocks,
    partialBlocks: named('partial'),
    unavailableBlocks: named('unavailable'),
  };
}
