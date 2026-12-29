import { createHash } from 'crypto';
import {
  HIP3_DEX_MAX,
  HIP3_REGISTRATIONS_LATEST,
  HIP3_REGISTRATIONS_MAX_ROWS,
  HIP3_REGISTRATIONS_PAGE_SIZE,
  HIP3_REGISTRATIONS_RECENT_MS,
  HIP3_REGISTRATIONS_STALE_AFTER_MS,
  HIP3_REGISTRATION_WINDOW_MS,
} from '../../constants/hip3';
import type { RegistrationCauses, RegistrationsByDex } from '../../contracts/hip3/auctions';
import {
  registrationCauseSchema,
  type Hip3RegistrationsByMonth,
  type Hip3RegistrationsOverview,
  type RegistrationCause,
  type RegistrationCauseGroup,
  type RegistrationRow,
  type RegistrationsCopy,
  type RegistrationsPage,
  type RegistrationsQueryStatus,
  type RegistrationWindow,
} from '../../contracts/hip3/registrations';
import type { Hip3DexRegistrations } from '../../contracts/hip3/dexs';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { SerializedAnswer } from '../perps/perps.markets';

/*
 * The registrations of the HIP-3 section, pure: the perp deploy feed (one JSON array, every attempt to register a
 * market on a HIP-3 DEX since the first one) turned into slim rows, the cause of each failure, and the views the
 * routes read (a page with filters, the Overview's block). No I/O, no clock but the one given.
 */

interface CausePattern {
  cause: Exclude<RegistrationCause, 'other'>;
  group: Exclude<RegistrationCauseGroup, 'other'>;
  pattern: RegExp;
}

/**
 * The failure texts the feed has shown so far, as case-insensitive patterns, the first match wins. Several texts
 * share a cause: the feed sometimes prefixes the same message with `Deploy gas auction error:` or
 * `Error deploying perp:`. A text no pattern matches is `other`, kept whole in `error`, never guessed.
 */
const CAUSES: readonly CausePattern[] = [
  { cause: 'below_auction_price', group: 'auction', pattern: /insufficient gas at current auction price/i },
  { cause: 'invalid_deployer', group: 'deployer', pattern: /invalid perp deployer or sub-deployer/i },
  { cause: 'auction_completed', group: 'auction', pattern: /gas auction completed/i },
  { cause: 'invalid_dex', group: 'deployer', pattern: /invalid perp dex/i },
  { cause: 'stake_too_low', group: 'stake', pattern: /insufficient stake/i },
  { cause: 'price_above_max', group: 'auction', pattern: /gas fee is greater than the maximum fee/i },
  { cause: 'unified_account', group: 'account', pattern: /unified account is active/i },
  { cause: 'name_charset', group: 'name', pattern: /upper case characters and digits/i },
  { cause: 'name_length', group: 'name', pattern: /between 1 and 9 characters/i },
  { cause: 'abstractions_enabled', group: 'account', pattern: /abstractions disabled/i },
];

/** The cause and group of a failure text. */
export function classifyRegistrationError(text: string): { cause: RegistrationCause; group: RegistrationCauseGroup } {
  const known = CAUSES.find((entry) => entry.pattern.test(text));
  return known ? { cause: known.cause, group: known.group } : { cause: 'other', group: 'other' };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * The oldest rows of the feed predate the `action` shape: `{ time, deployer, name, deployGas }`. They repeat the
 * first four registrations of the current shape (same instant, same market), so they are counted and left out.
 */
const isLegacyRow = (raw: Record<string, unknown>): boolean => !('action' in raw) && typeof raw.deployer === 'string' && typeof raw.name === 'string';

/**
 * One row of the feed, or null when it is not in a shape this version reads: a missing time, signer, hash or
 * market, an error that is neither null nor a text, an action that is not a market registration. A field that only
 * decorates the row (gas, block) is left null when it is not a number instead of losing the registration.
 */
export function parseRegistrationRow(raw: Record<string, unknown>): RegistrationRow | null {
  const action = raw.action;
  const register = isRecord(action) && isRecord(action.registerAsset) ? action.registerAsset : null;
  const request = register && isRecord(register.assetRequest) ? register.assetRequest : null;
  if (!register || !request) return null;
  const { time, user, hash, error } = raw;
  const market = request.coin;
  if (!isCount(time) || time === 0 || !nonEmptyString(user) || !nonEmptyString(hash) || !nonEmptyString(market) || typeof register.dex !== 'string') return null;
  if (error !== null && error !== undefined && !nonEmptyString(error)) return null;

  // The chain names a market `dex:NAME`; the DEX is the one the prefix and the `dex` field agree on, else none.
  const prefix = market.includes(':') ? market.slice(0, market.indexOf(':')).toLowerCase() : null;
  const declared = register.dex.trim().toLowerCase();
  const dex = declared !== '' && prefix === declared ? declared : null;
  const gasUsed = typeof raw.gasUsed === 'number' && Number.isFinite(raw.gasUsed) ? raw.gasUsed : null;
  const failure = typeof error === 'string' ? classifyRegistrationError(error) : null;
  return {
    time,
    user: user.toLowerCase(),
    market,
    dex,
    status: failure ? 'failed' : 'ok',
    error: typeof error === 'string' ? error : null,
    cause: failure?.cause ?? null,
    causeGroup: failure?.group ?? null,
    gasUsed,
    gasAbs: gasUsed === null ? null : Math.abs(gasUsed),
    reserve: register.maxGas === 0,
    dexSchema: isRecord(register.schema),
    hash,
    block: isCount(raw.block) ? raw.block : null,
  };
}

/** Newest first; two rows at the same instant keep a fixed order (by hash) so that a page never reshuffles. */
const newestFirst = (a: RegistrationRow, b: RegistrationRow): number => b.time - a.time || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);

/**
 * The first successful registration that carries a schema, per DEX: by Hyperliquid's definition the schema is only
 * sent with the first market of a new DEX, so its time is the creation of the DEX. A DEX created another way
 * (the feed holds no such row for 4 of the 10 DEX of 2026-12-07) has no entry: nothing is guessed.
 */
function createdTimes(rows: readonly RegistrationRow[]): RegistrationsCopy['created'] {
  const first = new Map<string, number>();
  for (const row of rows) {
    if (row.status !== 'ok' || row.dex === null || !row.dexSchema) continue;
    const seen = first.get(row.dex);
    if (seen === undefined || row.time < seen) first.set(row.dex, row.time);
  }
  return [...first.entries()]
    .map(([dex, createdAt]) => ({ dex, createdAt }))
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, HIP3_DEX_MAX);
}

/**
 * The digest of one read of the feed. Throws when the answer is not a registrations feed (not an array, or not one
 * row this version can read): the loop then keeps its last copy, an empty list never replaces a good one.
 */
export function buildRegistrationsCopy(feed: unknown, readAt: number, maxRows: number = HIP3_REGISTRATIONS_MAX_ROWS): RegistrationsCopy {
  if (!Array.isArray(feed)) throw new Error('the registrations feed is not an array');
  const parsed: RegistrationRow[] = [];
  let legacyRows = 0;
  let unreadRows = 0;
  for (const raw of feed as unknown[]) {
    if (!isRecord(raw)) {
      unreadRows += 1;
    } else if (isLegacyRow(raw)) {
      legacyRows += 1;
    } else {
      const row = parseRegistrationRow(raw);
      if (row) parsed.push(row);
      else unreadRows += 1;
    }
  }
  if (parsed.length === 0) throw new Error(`the registrations feed holds no row this version can read (${feed.length} rows, ${unreadRows} unreadable)`);
  parsed.sort(newestFirst);
  const rows = parsed.slice(0, maxRows);
  return { readAt, feedRows: feed.length, legacyRows, unreadRows, droppedRows: parsed.length - rows.length, rows, created: createdTimes(parsed) };
}

/** What the routes read: a copy with the figures worked out once, not per request. */
export interface RegistrationsView {
  readAt: number;
  /** Newest first. */
  rows: readonly RegistrationRow[];
  feedRows: number;
  legacyRows: number;
  unreadRows: number;
  droppedRows: number;
  /** The oldest row kept; null with no row. */
  firstAt: number | null;
  /** The DEX with at least one successful registration, the oldest first: part of the DEX registry. */
  dexCodes: readonly string[];
  /** Per DEX, when its first market was registered with a schema (see `createdTimes`). */
  createdAt: ReadonlyMap<string, number>;
  /** A failed attempt whose text no pattern knows is in the rows. */
  causeUnknown: boolean;
}

/** The view of a copy. */
export function registrationsViewOf(copy: RegistrationsCopy): RegistrationsView {
  const codes = new Set<string>();
  for (let i = copy.rows.length - 1; i >= 0; i -= 1) {
    const row = copy.rows[i];
    if (row.status === 'ok' && row.dex !== null) codes.add(row.dex);
  }
  for (const entry of copy.created) codes.add(entry.dex);
  return {
    readAt: copy.readAt,
    rows: copy.rows,
    feedRows: copy.feedRows,
    legacyRows: copy.legacyRows,
    unreadRows: copy.unreadRows,
    droppedRows: copy.droppedRows,
    firstAt: copy.rows.length === 0 ? null : copy.rows[copy.rows.length - 1].time,
    dexCodes: [...codes],
    createdAt: new Map(copy.created.map((entry) => [entry.dex, entry.createdAt])),
    causeUnknown: copy.rows.some((row) => row.cause === 'other'),
  };
}

/** How far to trust the digest at `now`, and why not fully: the word and the reasons a block or a page carries. */
export function registrationsHealth(view: RegistrationsView, now: number, truncated: boolean): { status: 'ok' | 'stale' | 'partial'; reasons: string[] } {
  const reasons: string[] = [];
  const stale = now - view.readAt > HIP3_REGISTRATIONS_STALE_AFTER_MS;
  if (stale) reasons.push(HIP3_REASON.REGISTRATIONS_STALE);
  if (view.unreadRows > 0) reasons.push(HIP3_REASON.REGISTRATIONS_ROWS_UNREAD);
  if (truncated) reasons.push(HIP3_REASON.REGISTRATIONS_TRUNCATED);
  // An unknown text changes no figure, it only asks for a pattern: the status stays, the reason is there to be read.
  if (view.causeUnknown) reasons.push(HIP3_REASON.REGISTRATIONS_CAUSE_UNKNOWN);
  const status = view.unreadRows > 0 || truncated ? 'partial' : stale ? 'stale' : 'ok';
  return { status, reasons };
}

/** Which attempts a page keeps: the DEX is already resolved against the registry. */
export type RegistrationsDexFilter = { kind: 'all' } | { kind: 'none' } | { kind: 'dex'; dex: string };

export interface RegistrationsPageQuery {
  status: RegistrationsQueryStatus;
  dex: RegistrationsDexFilter;
  window: RegistrationWindow;
  /** 1-based; beyond the last page the page is empty. */
  page: number;
}

/** Rows keep their DEX in lower case, whatever spelling the registry gave the code. */
const matchesDex = (row: RegistrationRow, filter: RegistrationsDexFilter): boolean =>
  filter.kind === 'all' || (filter.kind === 'none' ? row.dex === null : row.dex === filter.dex.toLowerCase());

/** Where a window starts: its span back from the digest's read time, so that its counts do not move between two reads; null for `all`. */
export function registrationsWindowStart(view: RegistrationsView, window: RegistrationWindow): number | null {
  const span = HIP3_REGISTRATION_WINDOW_MS[window];
  return span === null ? null : view.readAt - span;
}

/** The feed holds attempts older than the oldest kept, and the window reaches back to them. */
export function registrationsTruncated(view: RegistrationsView, windowStart: number | null): boolean {
  return view.droppedRows > 0 && (windowStart === null || (view.firstAt !== null && windowStart < view.firstAt));
}

/** One page of the attempts, from the view alone. */
export function registrationsPage(view: RegistrationsView, query: RegistrationsPageQuery, now: number): RegistrationsPage {
  const startsAt = registrationsWindowStart(view, query.window);
  const inScope = view.rows.filter((row) => (startsAt === null || row.time >= startsAt) && matchesDex(row, query.dex));
  const failed = inScope.reduce((n, row) => n + (row.status === 'failed' ? 1 : 0), 0);
  const kept = query.status === 'all' ? inScope : inScope.filter((row) => row.status === query.status);
  const truncated = registrationsTruncated(view, startsAt);
  const health = registrationsHealth(view, now, truncated);
  const from = (query.page - 1) * HIP3_REGISTRATIONS_PAGE_SIZE;
  return {
    status: health.status,
    readAt: view.readAt,
    source: ['liquidterminal'],
    reasons: health.reasons,
    query: {
      status: query.status,
      dex: query.dex.kind === 'all' ? null : query.dex.kind === 'none' ? 'none' : query.dex.dex,
      window: query.window,
    },
    windowStartsAt: startsAt,
    windowEndsAt: startsAt === null ? null : view.readAt,
    firstAt: view.firstAt,
    truncated,
    counts: { ok: inScope.length - failed, failed },
    total: kept.length,
    page: query.page,
    pageSize: HIP3_REGISTRATIONS_PAGE_SIZE,
    pages: Math.ceil(kept.length / HIP3_REGISTRATIONS_PAGE_SIZE),
    rows: kept.slice(from, from + HIP3_REGISTRATIONS_PAGE_SIZE),
  };
}

/** The data of the Overview's `registrations` block: the latest registered markets and the counts of its panel. */
export function registrationsOverviewData(view: RegistrationsView): Hip3RegistrationsOverview {
  const since30 = view.readAt - HIP3_REGISTRATIONS_RECENT_MS;
  let registered = 0;
  let failed = 0;
  let registered30d = 0;
  let failed30d = 0;
  for (const row of view.rows) {
    const recent = row.time >= since30;
    if (row.status === 'ok') {
      registered += 1;
      if (recent) registered30d += 1;
    } else {
      failed += 1;
      if (recent) failed30d += 1;
    }
  }
  return {
    latest: view.rows
      .filter((row) => row.status === 'ok')
      .slice(0, HIP3_REGISTRATIONS_LATEST)
      .map(({ time, dex, market, user, hash }) => ({ time, dex, market, user, hash })),
    counts: { registered30d, failed30d, registered, failed, firstAt: view.firstAt },
  };
}

/**
 * What the digest holds of each DEX, in one pass over its rows, by lower-case DEX code: the attempts that named it
 * (registered and failed), the same over the 30 days before the digest's read, and its first registered market. An
 * attempt that names no DEX belongs to none. A DEX the digest has no attempt for has no entry (the caller says 0).
 */
export function registrationsPerDex(view: RegistrationsView): ReadonlyMap<string, Hip3DexRegistrations> {
  const since30 = view.readAt - HIP3_REGISTRATIONS_RECENT_MS;
  const perDex = new Map<string, Hip3DexRegistrations>();
  for (const row of view.rows) {
    if (row.dex === null) continue;
    const entry = perDex.get(row.dex) ?? { registered: 0, failed: 0, last30d: { registered: 0, failed: 0 }, firstAt: null };
    const key = row.status === 'ok' ? 'registered' : 'failed';
    entry[key] += 1;
    if (row.time >= since30) entry.last30d[key] += 1;
    if (row.status === 'ok' && (entry.firstAt === null || row.time < entry.firstAt)) entry.firstAt = row.time;
    perDex.set(row.dex, entry);
  }
  return perDex;
}

/** The successful registrations of a window by DEX, the busiest first (ties by code). A registered market whose name does not carry its DEX is counted under `dex: null`. */
export function registrationsByDex(view: RegistrationsView, window: RegistrationWindow): RegistrationsByDex {
  const startsAt = registrationsWindowStart(view, window);
  const counts = new Map<string | null, number>();
  for (const row of view.rows) {
    if (row.status === 'ok' && (startsAt === null || row.time >= startsAt)) counts.set(row.dex, (counts.get(row.dex) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const rows = [...counts.entries()]
    .map(([dex, registered]) => ({ dex, registered, share: registered / total }))
    .sort((a, b) => b.registered - a.registered || String(a.dex).localeCompare(String(b.dex)));
  return { window, startsAt, endsAt: startsAt === null ? null : view.readAt, total, rows };
}

const monthIndex = (time: number): number => {
  const date = new Date(time);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
};

/** The attempts by UTC month over everything the digest keeps, and the registered ones by DEX. Every month between the first and the read is listed, at 0 when nothing happened. */
export function registrationsByMonth(view: RegistrationsView): Hip3RegistrationsByMonth {
  if (view.firstAt === null) return { months: [], registered: [], failed: [], byDex: [], firstAt: null };
  const first = monthIndex(view.firstAt);
  const length = Math.max(monthIndex(view.readAt), monthIndex(view.rows[0].time)) - first + 1;
  const zeros = (): number[] => Array.from({ length }, () => 0);
  const registered = zeros();
  const failed = zeros();
  const byDex = new Map<string | null, number[]>();
  for (const row of view.rows) {
    const at = monthIndex(row.time) - first;
    if (row.status !== 'ok') {
      failed[at] += 1;
      continue;
    }
    registered[at] += 1;
    const counts = byDex.get(row.dex) ?? zeros();
    counts[at] += 1;
    byDex.set(row.dex, counts);
  }
  const sum = (counts: readonly number[]): number => counts.reduce((total, count) => total + count, 0);
  return {
    months: registered.map((_, i) => `${Math.floor((first + i) / 12)}-${String(((first + i) % 12) + 1).padStart(2, '0')}`),
    registered,
    failed,
    byDex: [...byDex.entries()]
      .map(([dex, counts]) => ({ dex, registered: counts }))
      .sort((a, b) => sum(b.registered) - sum(a.registered) || String(a.dex).localeCompare(String(b.dex))),
    firstAt: view.firstAt,
  };
}

/** The failed attempts of a window by cause and by group, the most frequent first (ties in the order of the causes). Only causes that occur are listed. */
export function registrationCauses(view: RegistrationsView, window: RegistrationWindow): RegistrationCauses {
  const startsAt = registrationsWindowStart(view, window);
  const byCause = new Map<RegistrationCause, { group: RegistrationCauseGroup; count: number }>();
  const byGroup = new Map<RegistrationCauseGroup, number>();
  let failed = 0;
  for (const row of view.rows) {
    if (row.status !== 'failed' || row.cause === null || row.causeGroup === null || (startsAt !== null && row.time < startsAt)) continue;
    failed += 1;
    byCause.set(row.cause, { group: row.causeGroup, count: (byCause.get(row.cause)?.count ?? 0) + 1 });
    byGroup.set(row.causeGroup, (byGroup.get(row.causeGroup) ?? 0) + 1);
  }
  const order = registrationCauseSchema.options;
  return {
    window,
    startsAt,
    endsAt: startsAt === null ? null : view.readAt,
    failed,
    causes: [...byCause.entries()]
      .map(([cause, { group, count }]) => ({ cause, group, count, share: count / failed }))
      .sort((a, b) => b.count - a.count || order.indexOf(a.cause) - order.indexOf(b.cause)),
    groups: [...byGroup.entries()].map(([group, count]) => ({ group, count, share: count / failed })).sort((a, b) => b.count - a.count || a.group.localeCompare(b.group)),
  };
}

/**
 * A page serialized once, with a weak ETag that is a hash of the body without `readAt`: the loop reads the feed every
 * 5 minutes and almost every pass finds the same rows, so a client must keep its 304 across passes. A window
 * query still moves with the pass (its bounds are derived from the read time), a status change moves it too.
 */
export function registrationsAnswer(page: RegistrationsPage): SerializedAnswer {
  const body = JSON.stringify(page);
  const figures = JSON.stringify({ ...page, readAt: 0 });
  return { etag: `W/"hip3-registrations-${createHash('sha1').update(figures).digest('hex').slice(0, 16)}"`, json: `{"success":true,"data":${body}}` };
}
