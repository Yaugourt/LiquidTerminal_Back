import { DAT_HYPE_COIN, DAT_MARKET_STALE_MS, DAT_OLD_AFTER_DAYS } from '../../constants/dat';
import { DAT_REASON, type Amount, type Closes, type DatOverview, type Market, type Statement } from '../../contracts/dat/overview';
import type { DatTable, StatementRow } from './dat.table';

/* The answer of `GET /dat/overview`, from the table and the last market read. Pure. */

export interface MarketRead {
  readAt: number;
  priceUsd: number;
  circulating: number;
  total: number;
}

const DAY_MS = 86_400_000;
const positive = (value: unknown): number | null => {
  const parsed = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

/** The HYPE/USDC context of the spot poller's copy. Null when the copy, its time or one of the three figures is missing. */
export function readMarket(raw: unknown, at: unknown): MarketRead | null {
  const readAt = positive(at);
  const contexts: unknown = Array.isArray(raw) ? raw[1] : null;
  if (readAt === null || !Array.isArray(contexts)) return null;
  const hype = (contexts as (Record<string, unknown> | null)[]).find((context) => context?.coin === DAT_HYPE_COIN);
  const [priceUsd, circulating, total] = [positive(hype?.markPx), positive(hype?.circulatingSupply), positive(hype?.totalSupply)];
  return priceUsd !== null && circulating !== null && total !== null ? { readAt, priceUsd, circulating, total } : null;
}

/** The full days of the candles the HYPE section keeps: when they were read, and `[UTC day, close]`, oldest first. */
export interface ClosesRead {
  readAt: number;
  rows: [string, number][];
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The closes of that copy (`hype:section:candles`). The day in progress when it was read is not a close: it is left out. */
export function readClosesCopy(raw: unknown): ClosesRead | null {
  const { readAt: at, data } = (raw ?? {}) as { readAt?: unknown; data?: { hype?: unknown } };
  const readAt = positive(at);
  if (readAt === null || !Array.isArray(data?.hype)) return null;
  const rows = (data.hype as unknown[]).flatMap((row): [string, number][] => {
    const [day, close] = Array.isArray(row) ? (row as unknown[]) : [];
    const usd = positive(close);
    return typeof day === 'string' && usd !== null && day < dayOf(readAt) ? [[day, usd]] : [];
  });
  return rows.length > 0 ? { readAt, rows: rows.sort(([a], [b]) => a.localeCompare(b)) } : null;
}

/** Do the closes go to yesterday? Then nothing newer exists before the next UTC day. */
export const closesAreCurrent = (read: ClosesRead | null, now: number): boolean => read !== null && read.rows[read.rows.length - 1][0] >= dayOf(now - DAY_MS);

function closesFrom(first: string, read: ClosesRead | null, now: number): Closes {
  const rows = read?.rows.filter(([day]) => day >= first) ?? [];
  if (!read || rows.length === 0) return { status: 'unavailable', readAt: null, reasons: [DAT_REASON.CLOSES_NO_DATA], data: null };
  const current = closesAreCurrent(read, now);
  return { status: current ? 'ok' : 'stale', readAt: read.readAt, reasons: current ? [] : [DAT_REASON.CLOSES_BEHIND], data: { days: rows.map(([day]) => day), usd: rows.map(([, usd]) => usd) } };
}

const newestFirst = (a: StatementRow, b: StatementRow): number => b.asOf.localeCompare(a.asOf) || b.publishedOn.localeCompare(a.publishedOn) || a.id.localeCompare(b.id);
const roundTo = (value: number, step: number): number => Math.round(value / step) * step;

/** Amounts added up: known only as finely as the coarsest of them. */
function addUp(rows: readonly StatementRow[]): Amount {
  const roundedTo = Math.max(1, ...rows.map((row) => row.roundedTo));
  return { hype: roundTo(rows.reduce((sum, row) => sum + row.hype, 0), roundedTo), roundedTo };
}

function changeOf(row: StatementRow, sorted: readonly StatementRow[]): Statement['change'] {
  const own = sorted.filter(({ companyId }) => companyId === row.companyId);
  // The first of a day, newest document first, is the figure kept for that day.
  if (own.find(({ asOf }) => asOf === row.asOf) !== row) return { kind: 'sameDay' };
  const before = own.find(({ asOf }) => asOf < row.asOf);
  if (!before) return { kind: 'first' };
  const roundedTo = Math.max(row.roundedTo, before.roundedTo);
  return { kind: 'changed', hype: roundTo(row.hype - before.hype, roundedTo), roundedTo, since: before.asOf };
}

export function buildDatOverview(table: DatTable, read: MarketRead | null, closes: ClosesRead | null, now: number): DatOverview {
  const age = (day: string): number => Math.floor((now - Date.parse(`${day}T00:00:00Z`)) / DAY_MS);
  const sorted = [...table.statements].sort(newestFirst);
  const latestOf = (id: string): StatementRow => sorted.find(({ companyId }) => companyId === id)!;
  const heads = table.companies.map(({ id }) => latestOf(id)).sort((a, b) => b.hype - a.hype);

  const stale = read !== null && now - read.readAt > DAT_MARKET_STALE_MS;
  const market: Market = read
    ? { status: stale ? 'stale' : 'ok', readAt: read.readAt, reasons: stale ? [DAT_REASON.MARKET_STALE] : [], data: { priceUsd: read.priceUsd, circulating: read.circulating, total: read.total } }
    : { status: 'unavailable', readAt: null, reasons: [DAT_REASON.MARKET_NO_DATA], data: null };
  const against = (hype: number) => ({
    shareOfCirculating: read ? hype / read.circulating : null,
    shareOfTotal: read ? hype / read.total : null,
    valueUsd: read ? hype * read.priceUsd : null,
  });

  const sum = addUp(heads);
  const days = heads.map(({ asOf }) => asOf).sort();
  const [from, to] = [days[0], days[days.length - 1]];
  return {
    checkedOn: table.checkedOn,
    oldAfterDays: DAT_OLD_AFTER_DAYS,
    market,
    closes: closesFrom(sorted[sorted.length - 1].asOf, closes, now),
    sum: {
      ...sum,
      companies: heads.length,
      from,
      fromAgeDays: age(from),
      to,
      toAgeDays: age(to),
      withLiquidStaking: addUp(heads.filter((row) => row.withLiquidStaking)),
      notExact: addUp(heads.filter((row) => row.precision !== 'exact')),
      ...against(sum.hype),
    },
    companies: heads.map((row) => {
      const { id, name, ticker } = table.companies.find((company) => company.id === row.companyId)!;
      return { id, name, ticker, latestId: row.id, ...against(row.hype) };
    }),
    statements: sorted.map((row) => {
      const { figure: _figure, ...shown } = row;
      return { ...shown, latest: heads.includes(row), ageDays: age(row.asOf), change: changeOf(row, sorted) };
    }),
  };
}
