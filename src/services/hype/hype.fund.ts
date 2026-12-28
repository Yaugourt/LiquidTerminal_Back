import { FUND_DETAIL_DAYS } from '../../constants/hype';
import { addDays, DAY_MS, dayOf, HOUR_MS, hypeAmount, msOfDay } from './hype.days';

/* The Assistance Fund's executions: from raw fills to one row per UTC day, and from the rows to the copy the pages use. Pure. */

/** A HYPE buy of the fund. `id` tells one execution from another; null when the source gives no trade id. */
export interface FundFill {
  time: number;
  px: number;
  sz: number;
  id: string | null;
  /** What identifies a row without an id: two rows with the same one are the same execution read twice, or cannot be told apart. */
  fingerprint: string;
}

/** `[hype, usd, fills]` of each hour, the sizes as `[hundredths of HYPE, fills, usd]`, the gaps between executions as `[ms, count]`. */
export interface FundDayDetail {
  hours: [number, number, number][];
  sizes: [number, number, number][];
  gaps: [number, number][];
}

export interface FundDayFigures {
  day: string;
  hype: number;
  usd: number;
  fills: number;
  firstFillAt: number | null;
  lastFillAt: number | null;
  /** Executions without a trade id, each distinct row once. In no figure above. */
  unverified: { fills: number; hype: number; usd: number };
  /** Rows dropped because the same execution was already counted. */
  duplicates: number;
  detail: FundDayDetail;
}

export type FundDaySource = 'hyperliquid' | 'hypedexer';
export interface FundDayRow extends Omit<FundDayFigures, 'detail'> {
  /** Every execution of the day was read AND each has a trade id: only such a day enters a total. */
  complete: boolean;
  source: FundDaySource;
  readAt: number;
  /** Estimated credits the read cost; 0 on the free API. */
  credits: number;
  /** Null when the row was read without it (days outside the detail window). */
  detail: FundDayDetail | null;
}

type RawFill = Record<string, unknown>;
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

/** Times of HypeDexer are UTC without the letter that says so. */
export function fillTime(value: unknown): number {
  if (typeof value === 'number') return value;
  const iso = text(value);
  return Date.parse(/(Z|[+-]\d{2}:\d{2})$/.test(iso) ? iso : `${iso}Z`);
}

/**
 * The HYPE buys among raw fills of either source. The old rows of the data indexer write the side `Buy`, the recent ones
 * and Hyperliquid `B`. A trade id of 0 is no id (every row of 22 Mar to 25 May 2025): such a row keeps `id: null`. An
 * empty hash alone proves nothing: about one recent execution in eleven has one, with a real trade id.
 */
export function readFundFills(rows: readonly unknown[], hypeCoins: ReadonlySet<string>): FundFill[] {
  const fills: FundFill[] = [];
  for (const raw of rows as RawFill[]) {
    if (!hypeCoins.has(text(raw.coin)) || !['B', 'Buy'].includes(text(raw.side))) continue;
    const [time, px, sz] = [fillTime(raw.time), Number(raw.px), Number(raw.sz)];
    if (![time, px, sz].every(Number.isFinite) || px <= 0 || sz <= 0) continue;
    const tid = text(raw.tid);
    fills.push({
      time,
      px,
      sz,
      id: tid === '' || tid === '0' ? null : tid,
      fingerprint: [time, text(raw.coin), text(raw.oid), px, sz, text(raw.startPosition), text(raw.hash)].join('|'),
    });
  }
  return fills;
}

const bump = <K>(map: Map<K, number>, key: K, by = 1): void => void map.set(key, (map.get(key) ?? 0) + by);

/** The figures of one UTC day. An execution read twice counts once; one without an id never enters a total. */
export function foldFundDay(day: string, fills: readonly FundFill[]): FundDayFigures {
  const start = msOfDay(day);
  const seen = new Set<string>();
  const hours: [number, number, number][] = Array.from({ length: 24 }, () => [0, 0, 0]);
  const sizes = new Map<number, [number, number]>();
  const gaps = new Map<number, number>();
  const unverified = { fills: 0, hype: 0, usd: 0 };
  let [hype, usd, count, duplicates] = [0, 0, 0, 0];
  let first: number | null = null;
  let last: number | null = null;
  for (const fill of [...fills].sort((a, b) => a.time - b.time)) {
    if (fill.time < start || fill.time >= start + DAY_MS) continue;
    const key = fill.id ?? fill.fingerprint;
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    const value = fill.px * fill.sz;
    if (fill.id === null) {
      unverified.fills++;
      unverified.hype += fill.sz;
      unverified.usd += value;
      continue;
    }
    hype += fill.sz;
    usd += value;
    count++;
    const hour = hours[Math.floor((fill.time - start) / HOUR_MS)];
    hour[0] += fill.sz;
    hour[1] += value;
    hour[2]++;
    const size = Math.round(fill.sz * 100);
    const held = sizes.get(size) ?? [0, 0];
    sizes.set(size, [held[0] + 1, held[1] + value]);
    if (last !== null) bump(gaps, fill.time - last);
    first ??= fill.time;
    last = fill.time;
  }
  const money = (n: number): number => Math.round(n * 1e6) / 1e6;
  return {
    day,
    hype: hypeAmount(hype),
    usd: money(usd),
    fills: count,
    firstFillAt: first,
    lastFillAt: last,
    unverified: { fills: unverified.fills, hype: hypeAmount(unverified.hype), usd: money(unverified.usd) },
    duplicates,
    detail: {
      hours: hours.map(([h, u, n]) => [hypeAmount(h), money(u), n]),
      sizes: [...sizes].sort((a, b) => a[0] - b[0]).map(([size, [n, u]]) => [size, n, money(u)]),
      gaps: [...gaps].sort((a, b) => a[0] - b[0]),
    },
  };
}

/** The value in the middle of a `[value, count]` histogram sorted by value. */
export function medianOfHistogram(rows: readonly (readonly [number, number])[]): number | null {
  const total = rows.reduce((n, [, count]) => n + count, 0);
  if (total === 0) return null;
  const at = (rank: number): number => {
    let passed = 0;
    for (const [value, count] of rows) {
      passed += count;
      if (rank < passed) return value;
    }
    return rows[rows.length - 1][0];
  };
  return (at(Math.floor((total - 1) / 2)) + at(Math.floor(total / 2))) / 2;
}

const SIZE_CLASSES = [
  { key: 'lt1', below: 100 },
  { key: '1to10', below: 1_000 },
  { key: '10to50', below: 5_000 },
  { key: '50to100', below: 10_000 },
  { key: 'gte100', below: Infinity },
] as const;

export interface ExecutionsWindow {
  key: '7d' | '30d';
  from: string;
  to: string;
  daysRead: number;
  daysExpected: number;
  fills: number;
  medianSizeHype: number | null;
  largest: { hype: number; usd: number } | null;
  medianGapMs: number | null;
  longestPauseMs: number | null;
  sizeClasses: { key: (typeof SIZE_CLASSES)[number]['key']; fills: number; hype: number; shareOfHype: number | null; averagePriceUsd: number | null }[];
}

/** The `days` full days up to `lastDay`, from the detail of the ones read whole. */
export function executionsWindow(rows: readonly FundDayRow[], lastDay: string, days: 7 | 30): ExecutionsWindow {
  const from = addDays(lastDay, 1 - days);
  const inside = rows.filter((row) => row.complete && row.detail !== null && row.day >= from && row.day <= lastDay);
  const sizes = new Map<number, [number, number]>();
  const gaps = new Map<number, number>();
  inside.forEach((row, i) => {
    for (const [size, n, usd] of row.detail!.sizes) {
      const held = sizes.get(size) ?? [0, 0];
      sizes.set(size, [held[0] + n, held[1] + usd]);
    }
    for (const [gap, n] of row.detail!.gaps) bump(gaps, gap, n);
    const before = inside[i - 1];
    if (before && addDays(before.day, 1) === row.day && before.lastFillAt !== null && row.firstFillAt !== null) bump(gaps, row.firstFillAt - before.lastFillAt);
  });
  const bySize = [...sizes].sort((a, b) => a[0] - b[0]);
  const byGap = [...gaps].sort((a, b) => a[0] - b[0]);
  const totalHype = bySize.reduce((n, [size, [count]]) => n + (size / 100) * count, 0);
  const middle = medianOfHistogram(bySize.map(([size, [n]]) => [size, n] as const));
  const top = bySize[bySize.length - 1];
  return {
    key: days === 7 ? '7d' : '30d',
    from,
    to: lastDay,
    daysRead: inside.length,
    daysExpected: days,
    fills: bySize.reduce((n, [, [count]]) => n + count, 0),
    medianSizeHype: middle === null ? null : middle / 100,
    largest: top ? { hype: top[0] / 100, usd: top[1][1] / top[1][0] } : null,
    medianGapMs: medianOfHistogram(byGap),
    longestPauseMs: byGap.length ? byGap[byGap.length - 1][0] : null,
    sizeClasses: SIZE_CLASSES.map(({ key, below }, i) => {
      const lower = i === 0 ? 0 : SIZE_CLASSES[i - 1].below;
      const rowsOfClass = bySize.filter(([size]) => size >= lower && size < below);
      const fills = rowsOfClass.reduce((n, [, [count]]) => n + count, 0);
      const hype = rowsOfClass.reduce((n, [size, [count]]) => n + (size / 100) * count, 0);
      const usd = rowsOfClass.reduce((n, [, [, value]]) => n + value, 0);
      return { key, fills, hype: hypeAmount(hype), shareOfHype: totalHype > 0 ? hype / totalHype : null, averagePriceUsd: hype > 0 ? usd / hype : null };
    }),
  };
}

export type FundDayLight = Omit<FundDayRow, 'detail' | 'credits' | 'duplicates'>;
export interface FundHour {
  at: number;
  hype: number;
  usd: number;
  fills: number;
}
/** The stored days as the pages need them: every day light, the hours and the executions of the last 30. */
export interface FundDaysCopy {
  days: FundDayLight[];
  hours: FundHour[];
  executions: ExecutionsWindow[];
  /** The last full day the windows end on. */
  lastDay: string;
}

export function fundDaysCopy(rows: readonly FundDayRow[], now: number): FundDaysCopy {
  const lastDay = addDays(dayOf(now), -1);
  const sorted = [...rows].sort((a, b) => (a.day < b.day ? -1 : 1));
  const detailFrom = addDays(lastDay, 1 - FUND_DETAIL_DAYS);
  return {
    days: sorted.map((row) => ({
      day: row.day,
      hype: row.hype,
      usd: row.usd,
      fills: row.fills,
      firstFillAt: row.firstFillAt,
      lastFillAt: row.lastFillAt,
      unverified: row.unverified,
      complete: row.complete,
      source: row.source,
      readAt: row.readAt,
    })),
    hours: sorted
      .filter((row) => row.complete && row.detail !== null && row.day >= detailFrom)
      .flatMap((row) => row.detail!.hours.map(([hype, usd, fills], h) => ({ at: msOfDay(row.day) + h * HOUR_MS, hype, usd, fills }))),
    executions: [executionsWindow(sorted, lastDay, 7), executionsWindow(sorted, lastDay, 30)],
    lastDay,
  };
}

/** The running UTC day: its executions, kept so that the next read asks only for what came after. */
export interface FundTodayCopy {
  day: string;
  /** `[time, price, size, id]`, oldest first. */
  fills: [number, number, number, string][];
}

export function addTodayFills(previous: FundTodayCopy | null, day: string, fills: readonly FundFill[]): FundTodayCopy {
  const kept = previous?.day === day ? previous.fills : [];
  const seen = new Set(kept.map((fill) => fill[3]));
  const start = msOfDay(day);
  const added: FundTodayCopy['fills'] = [];
  for (const fill of fills) {
    if (fill.id === null || seen.has(fill.id) || fill.time < start || fill.time >= start + DAY_MS) continue;
    seen.add(fill.id);
    added.push([fill.time, fill.px, fill.sz, fill.id]);
  }
  return { day, fills: [...kept, ...added].sort((a, b) => a[0] - b[0]) };
}
