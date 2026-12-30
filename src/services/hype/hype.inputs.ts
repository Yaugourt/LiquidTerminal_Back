import {
  HYPE_ASSISTANCE_FUND,
  HYPE_CADENCE_MS,
  HYPE_CURVE_RANKS,
  HYPE_GENESIS_LARGE,
  HYPE_INCOME_STALE_AFTER_MS,
  HYPE_OWN_ADDRESSES,
  HYPE_RETIRED_QUOTE_TOKEN_INDEX,
  HYPE_SPOT_AUCTION_SPLIT_MS,
  HYPE_SPOT_COIN,
  HYPE_STALE_AFTER_MS,
  HYPE_STALE_CADENCES,
  HYPE_TOKEN_INDEX,
  USDC_TOKEN_INDEX,
  type HypeInput,
} from '../../constants/hype';
import type { FundDaysCopy, FundTodayCopy } from './hype.fund';
import type { LaunchCopy } from './hype.launch';
import { dayOf, dayStart } from './hype.days';

/* The inputs of the section: their compact shapes and the parsers from the upstream answers. Pure. */

/** An input as kept in Redis: what was read and when. */
export interface Copy<T> {
  readAt: number;
  data: T;
}

export interface SpotCopy {
  mark: number;
  prevDay: number | null;
  circulating: number;
  total: number;
  /** Live HYPE pairs and their rolling 24 h volume in dollars. */
  pairs: { coin: string; usdc: boolean; volumeUsd: number }[];
  /** Mark of each token against USDC, by token index: the value of what the fund holds. */
  marks: Record<string, number>;
}
export interface TokenCopy {
  max: number;
  total: number;
  circulating: number;
  emissionsReserve: number;
  nonCirculating: { address: string; hype: number }[];
  genesis: { recipients: number; hype: number; largest: { address: string; hype: number }[] };
}
export interface FundCopy {
  hype: number;
  entryNtl: number | null;
  usdc: number;
  /** Every other token held: index and amount. */
  others: { token: number; amount: number }[];
}
export interface ValidatorsCopy {
  staked: number;
  active: number;
  jailed: number;
  inactive: number;
  activeStake: number;
  rewardYear: number | null;
  top5Stake: number;
}
export interface DelegationsCopy {
  nonCirculatingAddress: number;
  assistanceFund: number;
}
/** Daily candles: `[UTC day, close]` of each market, the running day left in (the builders drop it). */
export type CandlesCopy = Record<'hype' | 'btc' | 'eth' | 'sol', [string, number][]> & {
  /** `[UTC day, HYPE traded]` on HYPE/USDC, from the same candles. Absent from a copy kept before the volume was. */
  hypeVolume?: [string, number][];
  /** `[UTC day, highest, lowest]` price of HYPE/USDC and of the BTC perp, from the same candles. Absent from a copy kept before they were. */
  hypeRange?: DayRange[];
  btcRange?: DayRange[];
};
export type DayRange = [day: string, high: number, low: number];
export interface LedgerCopy {
  /** Payments of the reserve yield, and transfers of the interest account to the fund. */
  payments: { at: number; usd: number }[];
  toFund: { at: number; usd: number }[];
}
export interface HoldersCopy {
  holders: number;
  hype: number;
  cohorts: { label: string; min: number; count: number; hype: number }[];
  top: { address: string; hype: number; staked: number }[];
  /** What the largest N addresses hold together. Absent from a copy kept before it was. */
  curve?: { all: HolderCurve; others: HolderCurve; leftOut: { address: string; hype: number }[] };
}
/** `sums`: `[N, HYPE of the N largest]`. */
export interface HolderCurve {
  holders: number;
  hype: number;
  sums: [number, number][];
}

/** The lists the income is made of. `perpSpot` rows are dollars; the HYPE ones are amounts, valued later at each day's close. */
export const INCOME_FEEDS = ['perpSpot', 'hip1', 'hip3', 'hip4', 'priority', 'reserve'] as const;
export type IncomeFeed = (typeof INCOME_FEEDS)[number];
/** By UTC day: `[perp, spot]` for `perpSpot`, `[usdc, hype]` for `hip1`, `[hype]` for `hip3` and `priority`, `[usd]` for the others. */
export interface IncomeFeedCopy {
  /** When the list was read; null when it is not known. */
  readAt: number | null;
  rows: Record<string, number[]>;
  /** The list came back at its row limit. */
  cut?: boolean;
}
export type IncomeCopy = Record<IncomeFeed, IncomeFeedCopy | null>;

export interface HypeInputs {
  spot: Copy<SpotCopy> | null;
  token: Copy<TokenCopy> | null;
  fund: Copy<FundCopy> | null;
  system: Copy<number> | null;
  validators: Copy<ValidatorsCopy> | null;
  delegations: Copy<DelegationsCopy> | null;
  candles: Copy<CandlesCopy> | null;
  ledger: Copy<LedgerCopy> | null;
  income: Copy<IncomeCopy> | null;
  holders: Copy<HoldersCopy> | null;
  fundDays: Copy<FundDaysCopy> | null;
  fundToday: Copy<FundTodayCopy> | null;
  launch: Copy<LaunchCopy> | null;
  now: number;
}

/** Is a copy of `input` read at `readAt` past its limit? */
export const isStale = (input: HypeInput, readAt: number, now: number): boolean => now - readAt > (HYPE_STALE_AFTER_MS[input] ?? HYPE_CADENCE_MS[input] * HYPE_STALE_CADENCES);
export const isFeedStale = (feed: IncomeFeed, readAt: number | null, now: number): boolean =>
  readAt !== null && now - readAt > (feed === 'perpSpot' ? HYPE_INCOME_STALE_AFTER_MS.perpSpot : HYPE_INCOME_STALE_AFTER_MS.other);

/** A number that must be there: an answer without it is unreadable, and the last copy is kept. */
function need(value: unknown, what: string): number {
  const n = typeof value === 'string' && value.trim() === '' ? Number.NaN : Number(value ?? Number.NaN);
  if (!Number.isFinite(n)) throw new Error(`${what}: not a number`);
  return n;
}
const optional = (value: unknown): number | null => {
  const n = Number(value ?? Number.NaN);
  return Number.isFinite(n) ? n : null;
};
function rowsOf(value: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`${what}: not a list`);
  return value as Record<string, unknown>[];
}

/** The live HYPE spot pairs of `spotMeta`, the one of the retired quote token left out. */
export function hypePairs(meta: unknown): { coin: string; quote: number }[] {
  const { universe } = (meta ?? {}) as { universe?: unknown };
  return rowsOf(universe, 'spotMeta.universe')
    .map((pair) => ({ coin: String(pair.name), tokens: pair.tokens as number[] }))
    .filter(({ tokens }) => tokens?.[0] === HYPE_TOKEN_INDEX && tokens[1] !== HYPE_RETIRED_QUOTE_TOKEN_INDEX)
    .map(({ coin, tokens }) => ({ coin, quote: tokens[1] }));
}

/** `[spotMeta, assetCtxs]` as Hyperliquid answers it and the spot poller keeps it. */
export function readSpot(raw: unknown): SpotCopy {
  const [meta, ctxs] = raw as [{ universe?: unknown }, unknown];
  const byCoin = new Map(rowsOf(ctxs, 'spot contexts').map((ctx) => [String(ctx.coin), ctx]));
  const main = byCoin.get(HYPE_SPOT_COIN);
  if (!main) throw new Error('spot contexts: no HYPE/USDC pair');
  const marks: Record<string, number> = {};
  for (const pair of rowsOf(meta?.universe, 'spotMeta.universe')) {
    const [base, quote] = pair.tokens as number[];
    const mark = optional(byCoin.get(String(pair.name))?.markPx);
    if (quote === USDC_TOKEN_INDEX && mark !== null && mark > 0) marks[base] = mark;
  }
  return {
    mark: need(main.markPx, 'markPx'),
    prevDay: optional(main.prevDayPx),
    circulating: need(main.circulatingSupply, 'circulatingSupply'),
    total: need(main.totalSupply, 'totalSupply'),
    pairs: hypePairs(meta).map(({ coin, quote }) => ({ coin, usdc: quote === USDC_TOKEN_INDEX, volumeUsd: optional(byCoin.get(coin)?.dayNtlVlm) ?? 0 })),
    marks,
  };
}

/** The launch distribution, every balance of it. */
export function readLaunchBalances(raw: unknown): { address: string; hype: number }[] {
  const { genesis } = (raw ?? {}) as { genesis?: { userBalances?: unknown } | null };
  const rows = rowsOf(genesis?.userBalances, 'genesis') as unknown as [string, string][];
  return rows.map(([address, amount]) => ({ address: address.toLowerCase(), hype: need(amount, 'genesis balance') }));
}

export function readToken(raw: unknown): TokenCopy {
  const token = (raw ?? {}) as Record<string, unknown>;
  const balances = readLaunchBalances(raw);
  return {
    max: need(token.maxSupply, 'maxSupply'),
    total: need(token.totalSupply, 'totalSupply'),
    circulating: need(token.circulatingSupply, 'circulatingSupply'),
    emissionsReserve: need(token.futureEmissions, 'futureEmissions'),
    nonCirculating: (rowsOf(token.nonCirculatingUserBalances, 'nonCirculatingUserBalances') as unknown as [string, string][]).map(([address, amount]) => ({
      address: address.toLowerCase(),
      hype: need(amount, 'non-circulating balance'),
    })),
    genesis: {
      recipients: balances.length,
      hype: balances.reduce((n, b) => n + b.hype, 0),
      largest: balances.filter((b) => b.hype >= HYPE_GENESIS_LARGE).sort((a, b) => b.hype - a.hype),
    },
  };
}

export function readFundBalances(raw: unknown): FundCopy {
  const balances = rowsOf((raw as { balances?: unknown } | null)?.balances, 'balances').map((b) => ({ token: need(b.token, 'token'), amount: need(b.total, 'total'), entry: optional(b.entryNtl) }));
  const hype = balances.find((b) => b.token === HYPE_TOKEN_INDEX);
  if (!hype) throw new Error('balances: the fund has no HYPE');
  return {
    hype: hype.amount,
    entryNtl: hype.entry !== null && hype.entry > 0 ? hype.entry : null,
    usdc: balances.find((b) => b.token === USDC_TOKEN_INDEX)?.amount ?? 0,
    others: balances.filter((b) => b.token !== HYPE_TOKEN_INDEX && b.token !== USDC_TOKEN_INDEX && b.amount > 0).map(({ token, amount }) => ({ token, amount })),
  };
}

export function readHypeBalance(raw: unknown): number {
  const row = rowsOf((raw as { balances?: unknown } | null)?.balances, 'balances').find((b) => b.token === HYPE_TOKEN_INDEX);
  return row ? need(row.total, 'total') : 0;
}

export function readValidators(raw: unknown): ValidatorsCopy {
  const rows = rowsOf(raw, 'validatorSummaries').map((v) => {
    const day = (v.stats as [string, { predictedApr?: unknown }][] | undefined)?.find(([period]) => period === 'day')?.[1];
    return { stake: need(v.stake, 'stake') / 1e8, active: v.isActive === true, jailed: v.isJailed === true, apr: optional(day?.predictedApr) };
  });
  if (rows.length === 0) throw new Error('validatorSummaries: empty');
  const active = rows.filter((v) => v.active && !v.jailed).sort((a, b) => b.stake - a.stake);
  const rated = active.filter((v) => v.apr !== null);
  const total = (list: typeof rows): number => list.reduce((n, v) => n + v.stake, 0);
  return {
    staked: total(rows),
    active: active.length,
    jailed: rows.filter((v) => v.jailed).length,
    inactive: rows.filter((v) => !v.active && !v.jailed).length,
    activeStake: total(active),
    rewardYear: total(rated) > 0 ? rated.reduce((n, v) => n + v.apr! * v.stake, 0) / total(rated) : null,
    top5Stake: total(active.slice(0, 5)),
  };
}

export const readDelegated = (raw: unknown): number => need((raw as { delegated?: unknown } | null)?.delegated, 'delegated');

export function readCloses(raw: unknown): [string, number][] {
  return rowsOf(raw, 'candles').map((c) => [dayOf(need(c.t, 'candle time')), need(c.c, 'candle close')]);
}

/** The amount of the base token traded each day, as the candle gives it. A candle without one is left out: the closes do not depend on it. */
export function readVolumes(raw: unknown): [string, number][] {
  return rowsOf(raw, 'candles').flatMap((c): [string, number][] => {
    const volume = optional(c.v);
    return volume === null ? [] : [[dayOf(need(c.t, 'candle time')), volume]];
  });
}

/** The highest and the lowest price of each day. A candle without them is left out, as for the volume. */
export function readRanges(raw: unknown): DayRange[] {
  return rowsOf(raw, 'candles').flatMap((c): DayRange[] => {
    const [high, low] = [optional(c.h), optional(c.l)];
    return high === null || low === null || low <= 0 || high < low ? [] : [[dayOf(need(c.t, 'candle time')), high, low]];
  });
}

/** The curve of a ranked list. A rank past the rows kept is left out, never extended. */
function curveOf(rows: readonly { amount: number }[], holders: number, hype: number): HolderCurve {
  const sums: [number, number][] = [];
  let held = 0;
  rows.forEach(({ amount }, i) => {
    held += amount;
    if ((HYPE_CURVE_RANKS as readonly number[]).includes(i + 1)) sums.push([i + 1, held]);
  });
  return { holders, hype, sums };
}

export function readHolders(view: { holdersCount: number; totalBalance: number; cohorts: { label: string; min: number; count: number; balance: number }[]; holders: { address: string; amount: number; staked: number }[] }): HoldersCopy {
  if (!view.holdersCount || view.holders.length === 0) throw new Error('holders: empty');
  const own = (row: { address: string }): boolean => HYPE_OWN_ADDRESSES.includes(row.address.toLowerCase());
  const leftOut = view.holders.filter(own).map(({ address, amount }) => ({ address: address.toLowerCase(), hype: amount }));
  return {
    holders: view.holdersCount,
    hype: view.totalBalance,
    cohorts: view.cohorts.map(({ label, min, count, balance }) => ({ label, min, count, hype: balance })),
    top: view.holders.slice(0, 10).map(({ address, amount, staked }) => ({ address: address.toLowerCase(), hype: amount, staked })),
    curve: {
      all: curveOf(view.holders, view.holdersCount, view.totalBalance),
      others: curveOf(
        view.holders.filter((row) => !own(row)),
        view.holdersCount - leftOut.length,
        view.totalBalance - leftOut.reduce((n, row) => n + row.hype, 0)
      ),
      leftOut,
    },
  };
}

/* Income */

/** What `RevenueService.readOriginFeeds()` gives: each list as read, with its time, or null when its source failed. */
export interface RawOriginFeeds {
  perpSpot: { readAt: number | null; rows: Map<string, { perp: number; spot: number }> } | null;
  hip1: { readAt: number | null; rows: { time: number; deployGas: string }[] } | null;
  hip3: { readAt: number | null; rows: { time: string; status: string; cleared_px: number | null }[]; cut: boolean } | null;
  hip4: { readAt: number | null; rows: { bucket: string; fees_usdc?: number | null }[] } | null;
  priority: { readAt: number | null; rows: { date: string; totalGas: number }[] } | null;
  reserve: { readAt: number | null; rows: Map<string, number> } | null;
}

function byDay(entries: Iterable<readonly [string, number[]]>): Record<string, number[]> {
  const rows: Record<string, number[]> = {};
  for (const [day, values] of entries) rows[day] = rows[day] ? rows[day].map((v, i) => v + values[i]) : values;
  return rows;
}
const utcMs = (iso: string): number => Date.parse(iso.endsWith('Z') ? iso : `${iso}Z`);

/**
 * The lists by UTC day, amounts as they were paid. A list that is empty is one that was not read: none of them is empty in
 * truth. A feed whose source failed keeps what the last copy held, with the time of that reading.
 */
export function foldIncome(raw: RawOriginFeeds, previous: IncomeCopy | null): IncomeCopy {
  if (Object.values(raw).every((f) => f === null)) throw new Error('income: no list could be read');
  const feed = (name: IncomeFeed, readAt: number | null | undefined, rows: Record<string, number[]>, cut = false): IncomeFeedCopy | null =>
    readAt === undefined || Object.keys(rows).length === 0 ? (previous?.[name] ?? null) : { readAt, rows, ...(cut ? { cut } : {}) };
  const positive = (n: number): boolean => Number.isFinite(n) && n > 0;
  const { perpSpot, hip1, hip3, hip4, priority, reserve } = raw;
  const copy: IncomeCopy = {
    perpSpot: feed('perpSpot', perpSpot?.readAt, byDay([...(perpSpot?.rows ?? [])].map(([day, v]) => [day, [v.perp, v.spot]] as const))),
    hip1: feed(
      'hip1',
      hip1?.readAt,
      byDay(
        (hip1?.rows ?? [])
          .map((a) => ({ time: a.time, paid: Math.abs(Number(a.deployGas)) }))
          .filter((a) => positive(a.paid))
          .map((a) => [dayOf(a.time), a.time >= HYPE_SPOT_AUCTION_SPLIT_MS ? [0, a.paid] : [a.paid, 0]] as const)
      )
    ),
    hip3: feed(
      'hip3',
      hip3?.readAt,
      byDay((hip3?.rows ?? []).filter((a) => a.status === 'closed' && positive(Number(a.cleared_px)) && Number.isFinite(utcMs(a.time))).map((a) => [dayOf(utcMs(a.time)), [Number(a.cleared_px)]] as const)),
      hip3?.cut
    ),
    hip4: feed('hip4', hip4?.readAt, byDay((hip4?.rows ?? []).filter((r) => positive(Number(r.fees_usdc)) && Number.isFinite(utcMs(r.bucket))).map((r) => [dayOf(utcMs(r.bucket)), [Number(r.fees_usdc)]] as const))),
    priority: feed('priority', priority?.readAt, byDay((priority?.rows ?? []).filter((r) => r.date && positive(Number(r.totalGas))).map((r) => [r.date.slice(0, 10), [Number(r.totalGas)]] as const))),
    reserve: feed('reserve', reserve?.readAt, byDay([...(reserve?.rows ?? [])].map(([day, usd]) => [day, [usd]] as const))),
  };
  if (Object.values(copy).every((f) => f === null)) throw new Error('income: no origin could be read');
  return copy;
}

/** Closes of FULL days only: the candle of the day that was running when they were READ is not a close, even past midnight. */
export function fullDayCloses(rows: readonly [string, number][], readAt: number): Map<string, number> {
  const running = dayOf(dayStart(readAt));
  return new Map(rows.filter(([day]) => day < running));
}
/** The same for the highest and the lowest price of the day. */
export function fullDayRanges(rows: readonly DayRange[] | undefined, readAt: number): Map<string, { high: number; low: number }> {
  const running = dayOf(dayStart(readAt));
  return new Map((rows ?? []).filter(([day]) => day < running).map(([day, high, low]) => [day, { high, low }]));
}

/** The ledger of the USDC interest account: payments in, and transfers to the fund. */
export function readLedger(rows: readonly { time: number; delta: { type: string; user?: string; destination?: string; token?: string; amount?: string } }[], interest: string, isPayment: (row: never) => boolean): LedgerCopy {
  const usd = (row: (typeof rows)[number]): { at: number; usd: number } => ({ at: row.time, usd: need(row.delta.amount, 'ledger amount') });
  return {
    payments: rows.filter((row) => isPayment(row as never)).map(usd),
    toFund: rows
      .filter(({ delta }) => delta.type === 'send' && delta.token === 'USDC' && delta.user?.toLowerCase() === interest && delta.destination?.toLowerCase() === HYPE_ASSISTANCE_FUND)
      .map(usd),
  };
}
