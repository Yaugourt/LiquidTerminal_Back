import { FUNDING_WINDOWS } from '../../../src/constants/perps.funding';
import type { FundingDigest, FundingMarketDigest, FundingWindow, FundingWindowDigest } from '../../../src/contracts/perps/funding';
import type { ReferenceViews } from '../../../src/services/perps/perps.reference.reader';
import { PerpsSnapshotService, type PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FULL_HIP3, FULL_NATIVE, hip3Input, nativeInput, type MockupMarket } from './mockup-inputs';
import { CAPS, CATEGORIES } from './reference-inputs';

/**
 * Inputs of the Funding tab. The market side is the mockup's reading of 2026-11-21 (354 markets, the same
 * one every Overview test starts from) or markets made by hand; the history side is made by hand or
 * synthetic. `aggregateHours` does in memory what `readFundingDigest` does in SQL, so a test can feed the
 * same hourly rows to both and compare.
 */

const HOUR_MS = 3_600_000;

/** The second read of the mockup's reading (the replayed refresh): the moment the market figures are as of. */
export const FUNDING_AT = Date.UTC(2026, 10, 21, 9, 43, 42);

const BOTH_REFERENCE: ReferenceViews = { caps: CAPS, categories: CATEGORIES, limits: null };

/** A snapshot of the mockup's full reading at `FUNDING_AT`, with the copies named present. */
export async function fullSnapshot(copies: { native?: boolean; hip3?: boolean; categories?: boolean } = {}): Promise<PerpsSnapshot> {
  const snapshot = await new PerpsSnapshotService({
    readNative: async () => (copies.native === false ? null : { contexts: FULL_NATIVE, at: FUNDING_AT - 1_500 }),
    readHip3: async () => (copies.hip3 === false ? null : { ...FULL_HIP3, readAt: FUNDING_AT - 40_000, liveAt: FUNDING_AT - 12_000 }),
    readReference: async () => (copies.categories === false ? { caps: CAPS, categories: null, limits: null } : BOTH_REFERENCE),
    now: () => FUNDING_AT,
  }).get();
  if (!snapshot) throw new Error('no snapshot');
  return snapshot;
}

/** A market made by hand: 1 M of open interest at a price of 100 and a funding of 0.0000125 an hour, unless said. */
export function market(c: string, over: Partial<MockupMarket> = {}): MockupMarket {
  return {
    c,
    d: c.includes(':') ? c.slice(0, c.indexOf(':')) : null,
    v: 5_000_000,
    oi: 1_000_000,
    px: 100,
    prev: 100,
    f: 0.0000125,
    pr: 0,
    or: 100,
    mid: 100,
    ib: 100,
    ia: 100,
    bv: 50_000,
    lev: 10,
    iso: false,
    ...over,
  };
}

/** A snapshot of markets made by hand (the natives are the ones without a DEX). Every reference copy is absent unless `categories` is given. */
export async function handSnapshot(markets: MockupMarket[], options: { categories?: boolean } = {}): Promise<PerpsSnapshot> {
  const native = markets.filter((m) => m.d === null);
  const hip3 = markets.filter((m) => m.d !== null);
  const snapshot = await new PerpsSnapshotService({
    readNative: async () => ({ contexts: nativeInput(native), at: FUNDING_AT - 1_500 }),
    readHip3: async () => (hip3.length === 0 ? null : { ...hip3Input(hip3, false), readAt: FUNDING_AT - 40_000, liveAt: FUNDING_AT - 12_000 }),
    readReference: async () => (options.categories ? BOTH_REFERENCE : { caps: null, categories: null, limits: null }),
    now: () => FUNDING_AT,
  }).get();
  if (!snapshot) throw new Error('no snapshot');
  return snapshot;
}

/** One hour of the hourly table, as the funding columns hold it. */
export interface HourFigures {
  hourMs: number;
  paid: number | null;
  sampled: number | null;
}

/** The start of the UTC hour that holds `ms`. */
export const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;

/** One window of `readFundingDigest`, worked out in memory from a market's hourly rows. */
function windowOf(rows: readonly HourFigures[], toHour: number, key: FundingWindow): FundingWindowDigest {
  const from = toHour - (FUNDING_WINDOWS[key].hours - 1) * HOUR_MS;
  const inWindow = rows.filter((row) => row.hourMs >= from && row.hourMs <= toHour).sort((a, b) => a.hourMs - b.hourMs);
  const rates = inWindow.map((row) => row.paid ?? row.sampled).filter((rate): rate is number => rate !== null);
  return {
    hours: rates.length,
    paidHours: inWindow.filter((row) => row.paid !== null).length,
    sum: rates.length === 0 ? null : rates.reduce((sum, rate) => sum + rate, 0),
    first: rates[0] ?? null,
    last: rates.length === 0 ? null : rates[rates.length - 1],
  };
}

/** What the statement answers for one market: its three windows. */
export function aggregateHours(market: string, rows: readonly HourFigures[], toHour: number): FundingMarketDigest {
  return { market, '24h': windowOf(rows, toHour, '24h'), '7d': windowOf(rows, toHour, '7d'), '30d': windowOf(rows, toHour, '30d') };
}

/** A window digest made by hand. `rate` is the same every hour, `first` and `last` default to it. */
export function windowDigest(hours: number, over: { paidHours?: number; rate?: number; first?: number | null; last?: number | null } = {}): FundingWindowDigest {
  const rate = over.rate ?? 0.00001;
  return {
    hours,
    paidHours: over.paidHours ?? 0,
    sum: hours === 0 ? null : rate * hours,
    first: hours === 0 ? null : (over.first ?? rate),
    last: hours === 0 ? null : (over.last ?? rate),
  };
}

/** A market whose three windows are covered in full by `paid` ('paid'), by the sampled rate ('sampled') or half and half ('mixed'). */
export function fullyCovered(market: string, basis: 'paid' | 'sampled' | 'mixed', over: { rate?: number; first?: number; last?: number } = {}): FundingMarketDigest {
  const window = (key: FundingWindow): FundingWindowDigest => {
    const hours = FUNDING_WINDOWS[key].hours;
    return windowDigest(hours, { ...over, paidHours: basis === 'paid' ? hours : basis === 'sampled' ? 0 : Math.floor(hours / 2) });
  };
  return { market, '24h': window('24h'), '7d': window('7d'), '30d': window('30d') };
}

export const digestOf = (markets: FundingMarketDigest[], readAtMs: number = FUNDING_AT - 30_000): FundingDigest => ({
  readAtMs,
  toHourMs: hourOf(readAtMs),
  markets,
});

/** A repeatable pseudo-random number in [0, 1) from a market and an hour: the same input always gives the same figure. */
function noise(market: string, hourMs: number): number {
  let hash = 2166136261;
  for (const char of `${market}|${hourMs}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return ((hash >>> 0) % 10_000) / 10_000;
}

/**
 * SYNTHETIC hourly funding of one market, made up: `days` days of hours ending with `toHour`, around the
 * market's current rate (a `flipper` is on the other side of zero until 12 hours ago), with about 3 % of
 * the hours missing, every hour up to `paidUntil` a paid one and the later ones sampled. Nothing here is a reading.
 */
export function syntheticHours(options: { market: string; rate: number; toHour: number; days: number; paidUntil: number; flipper?: boolean }): HourFigures[] {
  const rows: HourFigures[] = [];
  for (let hourMs = options.toHour - (options.days * 24 - 1) * HOUR_MS; hourMs <= options.toHour; hourMs += HOUR_MS) {
    if (noise(options.market, hourMs) < 0.03) continue;
    const wave = Math.sin(hourMs / HOUR_MS / 9) * 0.6;
    // A flipper was on the other side of zero until 12 hours ago, so it changed side inside every window.
    const side = options.flipper && hourMs < options.toHour - 12 * HOUR_MS ? -1 : 1;
    const value = options.rate * (1 + wave) * side;
    rows.push(hourMs <= options.paidUntil ? { hourMs, paid: value, sampled: value * 0.98 } : { hourMs, paid: null, sampled: value });
  }
  return rows;
}

/** The whole synthetic table of the 354 markets of a snapshot, as digests (see `syntheticHours`). Every 17th market flips side during the last day. */
export function syntheticDigest(snapshot: PerpsSnapshot, options: { days: number; paidUntil: number }): FundingDigest {
  const toHour = hourOf(FUNDING_AT);
  const markets: FundingMarketDigest[] = [];
  snapshot.perps.rows.forEach((row, index) => {
    if (row.fundingRate === null) return;
    const hours = syntheticHours({ market: row.id, rate: row.fundingRate, toHour, days: options.days, paidUntil: options.paidUntil, flipper: index % 17 === 0 });
    markets.push(aggregateHours(row.id, hours, toHour));
  });
  return { readAtMs: FUNDING_AT - 30_000, toHourMs: toHour, markets };
}
