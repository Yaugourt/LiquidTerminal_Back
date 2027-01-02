import { TRADERS_DAYS_STALE_AFTER_MS, TRADERS_LIQUIDATED_DAYS_AGAIN_MS, TRADERS_LIQUIDATED_DAYS_EMPTY_HOURS, TRADERS_LIQUIDATED_DAYS_FINAL_MS, TRADERS_LIQUIDATED_DAYS_KEPT, TRADERS_LIQUIDATED_DAYS_SETTLE_MS } from '../../constants/traders';
import type { TradersDays } from '../../contracts/traders/days';
import { TRADERS_REASON, type TradersReason } from '../../contracts/traders/status';
import { METRIC } from '../../types/metrics-history.types';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';

/*
 * The daily series of the Traders section: one value per closed UTC day. Pure: the statements are in
 * `traders.days.reader.ts`, the copies and the clock in `traders.days.service.ts`.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const dayStart = (ms: number): number => Math.floor(ms / DAY) * DAY;

/** One hourly sample of a headline count. */
export interface DaySample {
  metric: string;
  time: number;
  value: number;
}

/** A UTC day of our liquidation table as counted; `hours` is how many of its hours hold a row. */
export interface CountedDay {
  day: number;
  wallets: number;
  hours: number;
  events: number;
  usd: number;
}

/** A day as kept: its count (null when the table held nothing that day), and when it was counted. */
export interface KeptDay {
  counted: CountedDay | null;
  at: number;
}

/** The copy of the liquidated wallets, by the day's first millisecond. */
export type LiquidatedDays = Record<string, KeptDay>;

/** Is the table whole over that day? Hyperliquid liquidates in every hour of a normal day. */
export const isWhole = (kept: KeptDay | undefined): boolean => kept !== undefined && kept.counted !== null && kept.counted.hours >= 24 - TRADERS_LIQUIDATED_DAYS_EMPTY_HOURS;

/**
 * The closed days to count now, newest first: those never counted, and those left out that a repair of the table may have
 * completed since. A whole day is final: it is never read twice.
 */
export function daysToCount(kept: LiquidatedDays, now: number): number[] {
  const newest = dayStart(now - TRADERS_LIQUIDATED_DAYS_SETTLE_MS) - DAY;
  return Array.from({ length: TRADERS_LIQUIDATED_DAYS_KEPT }, (_, back) => newest - back * DAY).filter((day) => {
    const own = kept[day];
    if (!own) return true;
    if (isWhole(own)) return false;
    return own.at < day + DAY + TRADERS_LIQUIDATED_DAYS_FINAL_MS && now - own.at >= TRADERS_LIQUIDATED_DAYS_AGAIN_MS;
  });
}

/** The first run of days that follow each other, `most` at the most: one statement reads one range. */
export function firstRange(days: readonly number[], most: number): { from: number; to: number; days: number[] } | null {
  if (days.length === 0) return null;
  const run = [days[0]];
  while (run.length < most && days[run.length] === run[run.length - 1] - DAY) run.push(days[run.length]);
  return { from: run[run.length - 1], to: run[0] + DAY, days: run };
}

/** The copy with a range counted: a day the table holds nothing for is kept as such, and days too old are let go. */
export function withCounted(kept: LiquidatedDays, asked: readonly number[], counted: readonly CountedDay[], now: number): LiquidatedDays {
  const byDay = new Map(counted.map((row) => [row.day, row]));
  const oldest = dayStart(now) - (TRADERS_LIQUIDATED_DAYS_KEPT + 1) * DAY;
  const next = Object.fromEntries(Object.entries(kept).filter(([day]) => Number(day) >= oldest));
  for (const day of asked) next[day] = { counted: byDay.get(day) ?? null, at: now };
  return next;
}

export interface TradersDaysInput {
  /** Null when the samples could not be read; an empty list when they were read and none is stored. */
  samples: { rows: DaySample[]; readAt: number } | null;
  liquidated: LiquidatedDays | null;
  btc: { rows: [string, number][]; readAt: number } | null;
  now: number;
}

/** The value of a metric for each UTC day that was closed when the samples were read: the sample of its last hour. */
export function dayValues(rows: readonly DaySample[], metric: string, readAt: number): { day: number; value: number }[] {
  const byDay = new Map<number, number>();
  for (const row of rows) {
    const day = dayStart(row.time);
    if (row.metric === metric && Math.floor((row.time - day) / HOUR) === 23 && day + DAY <= readAt && row.value > 0) byDay.set(day, row.value);
  }
  return [...byDay.entries()].sort(([a], [b]) => a - b).map(([day, value]) => ({ day, value }));
}

function part(rows: readonly { day: number }[], readAt: number | null, source: Part['source'], empty: TradersReason, now: number): Part {
  if (rows.length === 0) return missingPart(empty);
  const stale = now - (rows[rows.length - 1].day + DAY) > TRADERS_DAYS_STALE_AFTER_MS;
  return { status: stale ? 'stale' : 'ok', readAt, source, reasons: stale ? [TRADERS_REASON.DAYS_STALE] : [] };
}

/** The daily series for the copies given. Pure. */
export function buildTradersDays({ samples, liquidated, btc, now }: TradersDaysInput): TradersDays {
  const active = dayValues(samples?.rows ?? [], METRIC.ACTIVE_USERS_24H, samples?.readAt ?? 0).map(({ day, value }) => ({ day, count: Math.round(value) }));
  const fees = dayValues(samples?.rows ?? [], METRIC.TOTAL_FEES_24H, samples?.readAt ?? 0).map(({ day, value }) => ({ day, usd: value }));

  const keptDays = Object.entries(liquidated ?? {})
    .map(([day, kept]) => ({ day: Number(day), kept }))
    .sort((a, b) => a.day - b.day);
  const whole = keptDays.flatMap(({ day, kept }) => (isWhole(kept) ? [{ day, wallets: required(kept.counted).wallets, events: required(kept.counted).events, usd: required(kept.counted).usd }] : []));
  // Before the first whole day the table did not exist: those days are not holes in it.
  const leftOut = keptDays.flatMap(({ day, kept }) => (!isWhole(kept) && whole.length > 0 && day > whole[0].day ? [day] : []));
  const countedAt = keptDays.reduce<number | null>((latest, { kept }) => (latest === null || kept.at > latest ? kept.at : latest), null);

  const from = active[0]?.day ?? null;
  const closes = (btc?.rows ?? []).flatMap(([iso, close]) => {
    const day = Date.parse(`${iso}T00:00:00Z`);
    // A candle read during its day is not a close. The close before the first day is kept: the first day's own move needs it.
    return Number.isFinite(day) && close > 0 && day + DAY <= (btc?.readAt ?? 0) && (from === null || day >= from - DAY) ? [{ day, close }] : [];
  });

  return {
    active: blockNeedingAll([part(active, samples?.readAt ?? null, ['liquidterminal', 'hypedexer'], samples ? TRADERS_REASON.SERIES_EMPTY : TRADERS_REASON.SAMPLES_NOT_READ, now)], () => ({ rows: active })),
    fees: blockNeedingAll([part(fees, samples?.readAt ?? null, ['liquidterminal', 'hypedexer'], samples ? TRADERS_REASON.FEES_EMPTY : TRADERS_REASON.SAMPLES_NOT_READ, now)], () => ({ rows: fees })),
    liquidated: blockNeedingAll([part(whole, countedAt, ['liquidterminal', 'hypedexer'], TRADERS_REASON.LIQUIDATED_DAYS_EMPTY, now)], () => ({ rows: whole, leftOut })),
    btc: blockNeedingAll([part(closes, btc?.readAt ?? null, ['hyperliquid'], TRADERS_REASON.BTC_NO_COPY, now)], () => ({ rows: closes })),
  };
}

export const hasDaysData = (answer: TradersDays): boolean => [answer.active, answer.fees, answer.liquidated, answer.btc].some((block) => block.data !== null);
