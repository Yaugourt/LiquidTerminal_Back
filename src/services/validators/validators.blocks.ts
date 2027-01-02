import { VALIDATORS_REASON, type ValidatorsBlock, type ValidatorsPage, type ValidatorsStatus } from '../../contracts/validators/status';

/** What was read and when. */
export interface Copy<T> {
  readAt: number;
  data: T;
}

/** An input as a block sees it: when it was read, whether it is past its limit, or why there is none. */
export interface Part {
  present: boolean;
  times: number[];
  stale: boolean;
  reasons: string[];
}
export const absent = (reason: string): Part => ({ present: false, times: [], stale: false, reasons: [reason] });
export function partOf(copy: Copy<unknown> | null, staleMs: number, now: number, missing: string): Part {
  if (!copy) return absent(missing);
  const stale = now - copy.readAt > staleMs;
  return { present: true, times: [copy.readAt], stale, reasons: stale ? [VALIDATORS_REASON.COPY_STALE] : [] };
}

const unique = (values: string[]): string[] => [...new Set(values)];

/**
 * A block from its inputs. One of `needs` missing: `unavailable`. One of `likes` missing, or a gap the builder reports
 * through `flag`: `partial`. An input past its limit: `stale`, whatever else is missing. A builder that answers a
 * reason instead of data has nothing to show.
 */
export function makeBlock<T extends object>(needs: Part[], likes: Part[], build: (flag: (reason: string) => void) => T | string): ValidatorsBlock<T> {
  const none = (reasons: string[]): ValidatorsBlock<T> => ({ status: 'unavailable', readAt: null, readTo: null, reasons: unique(reasons), data: null });
  const missing = needs.filter((part) => !part.present);
  if (missing.length > 0) return none(missing.flatMap((part) => part.reasons));
  const flags: string[] = [];
  const data = build((reason) => flags.push(reason));
  if (typeof data === 'string') return none([data]);
  const parts = [...needs, ...likes];
  const used = parts.filter((part) => part.present);
  const times = used.flatMap((part) => part.times);
  let status: ValidatorsStatus = 'ok';
  if (used.length < parts.length || flags.length > 0) status = 'partial';
  if (used.some((part) => part.stale)) status = 'stale';
  return {
    status,
    readAt: times.length ? Math.min(...times) : null,
    readTo: times.length ? Math.max(...times) : null,
    reasons: unique([...parts.flatMap((part) => part.reasons), ...flags]),
    data,
  };
}

/** The state of the page from its blocks. */
export function pageOf(blocks: Record<string, ValidatorsBlock<unknown>>, notServed: ValidatorsPage['notServed']): ValidatorsPage {
  const entries = Object.entries(blocks);
  const named = (status: ValidatorsStatus): string[] => entries.filter(([, block]) => block.status === status).map(([name]) => name);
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
    notServed,
  };
}
