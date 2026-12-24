import { Prisma, type PrismaClient } from '../../../prisma-historical/generated/client';
import { prismaHistorical } from '../../core/prisma.historical.service';
import { instant } from '../../repositories/prisma/liquidation-events.sql';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { planFutureRowRepair, type StoredLiquidation } from '../../utils/liquidation-repair';

/**
 * Repairs the stored `raw_liquidations` rows that the provider dated years ahead
 * (a `time_ms` and a `mark_px` multiplied by a whole number from 2 to 10), by
 * the rule of `src/utils/liquidation-repair.ts`. New rows are repaired on
 * arrival; this one is for the rows stored before that. It runs once when the
 * server starts (`runStartupFutureRepair`) and from
 * `scripts/repair-future-liquidations.ts`, which is the same function.
 *
 * A row the rule cannot explain is left as it is: it stays out of every window
 * and stays counted in the `quality` block of `GET /perps/liquidations`.
 */

/** A start repairs at most this many rows; a longer backlog is finished by the next start. */
export const FUTURE_REPAIR_MAX_ROWS = 5_000;
/** A start stops writing after this long, so a slow database cannot hold the boot. */
export const FUTURE_REPAIR_BUDGET_MS = 20_000;
const SWITCH = 'LIQUIDATIONS_FUTURE_REPAIR_ENABLED';

/** The statements the repair sends: the pool's client, or a fake in a test. */
export type FutureRepairDb = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

interface CandidateRow {
  tid: bigint;
  coin: string;
  time_ms: bigint;
  mark_px: number;
  fill_px_vwap: number | null;
  /** Epoch milliseconds, computed in SQL: a timestamptz read back as a Date is off by the session's zone offset on a session that is not UTC. */
  ingested_at_ms: number;
  raw_time: string | null;
}

export interface FutureRepairOptions {
  /** False reads and plans only; nothing is written. */
  apply: boolean;
  /** The moment "the future" starts at. Default: now. */
  now?: Date;
  /** Rows examined at most (default `FUTURE_REPAIR_MAX_ROWS`). */
  maxRows?: number;
  /** Time after which no further row is written (default none). */
  budgetMs?: number;
  /** The clock of the budget; a test passes its own. */
  clock?: () => number;
}

/** What happened to one candidate row. */
export interface FutureRepairRow {
  tid: number;
  coin: string;
  outcome: 'repaired' | 'would-repair' | 'untouched' | 'changed';
  /** Why it was left untouched. */
  reason?: string;
  multiple?: number;
  decidedBy?: 'iso-time' | 'ingestion-date';
  timeMs: number;
  repairedTimeMs?: number;
  markPx: number;
  repairedMarkPx?: number;
}

export interface FutureRepairReport {
  /** Rows dated after `now` and more than a day after their ingestion that were read. */
  examined: number;
  /** Rows written (or, in a dry run, that would be written). */
  repaired: number;
  /** Rows no multiple explains, left as they are. */
  untouched: number;
  /** Rows another writer changed between the read and the write: skipped, the next run sees them again. */
  changed: number;
  /** True when the row limit or the time budget stopped the pass before the last candidate. */
  truncated: boolean;
  rows: FutureRepairRow[];
}

/**
 * The candidates, oldest `time` first so the `time` index is read as a range: only the rows
 * dated after `now` are touched, never the table. One row more than `limit` is asked for, to
 * know whether the limit cut the list.
 */
async function readCandidates(db: FutureRepairDb, now: Date, limit: number): Promise<CandidateRow[]> {
  return db.$queryRaw<CandidateRow[]>(Prisma.sql`
    SELECT tid, coin, time_ms, mark_px, fill_px_vwap,
           (extract(epoch FROM ingested_at) * 1000)::float8 AS ingested_at_ms,
           raw_data->>'time' AS raw_time
    FROM raw_liquidations
    WHERE time > ${instant(now)} AND time > ingested_at + interval '1 day'
    ORDER BY time, tid
    LIMIT ${limit + 1}
  `);
}

/**
 * Reads the rows dated in the future, plans each one, and writes the plans that
 * the rule can make. Bounded by `maxRows` and `budgetMs`, idempotent (a repaired
 * row no longer matches), and safe beside the ingestion: the write names the
 * `time_ms` it read, so a row that changed since is skipped. `raw_data` is the
 * provider's payload and stays as received.
 */
export async function repairFutureLiquidations(db: FutureRepairDb, options: FutureRepairOptions): Promise<FutureRepairReport> {
  const maxRows = options.maxRows ?? FUTURE_REPAIR_MAX_ROWS;
  const clock = options.clock ?? Date.now;
  const deadline = options.budgetMs === undefined ? Infinity : clock() + options.budgetMs;
  const found = await readCandidates(db, options.now ?? new Date(), maxRows);
  const report: FutureRepairReport = { examined: 0, repaired: 0, untouched: 0, changed: 0, truncated: found.length > maxRows, rows: [] };
  for (const row of found.slice(0, maxRows)) {
    if (clock() >= deadline) {
      report.truncated = true;
      break;
    }
    report.examined += 1;
    await handle(db, row, options.apply, report);
  }
  return report;
}

async function handle(db: FutureRepairDb, row: CandidateRow, apply: boolean, report: FutureRepairReport): Promise<void> {
  const stored: StoredLiquidation = {
    tid: Number(row.tid),
    coin: row.coin,
    timeMs: Number(row.time_ms),
    markPx: row.mark_px,
    fillPxVwap: row.fill_px_vwap,
    ingestedAtMs: Math.round(row.ingested_at_ms),
    rawIsoTime: row.raw_time,
  };
  const plan = planFutureRowRepair(stored);
  const base = { tid: stored.tid, coin: stored.coin, timeMs: stored.timeMs, markPx: stored.markPx };
  if (plan.kind === 'untouched') {
    report.untouched += 1;
    report.rows.push({ ...base, outcome: 'untouched', reason: plan.reason });
    return;
  }
  const repaired = { multiple: plan.multiple, decidedBy: plan.decidedBy, repairedTimeMs: plan.timeMs, repairedMarkPx: plan.markPx };
  if (!apply) {
    report.repaired += 1;
    report.rows.push({ ...base, ...repaired, outcome: 'would-repair' });
    return;
  }
  // The old time_ms in the WHERE keeps a row that changed since the read from being overwritten.
  const written = await db.$executeRaw`
    UPDATE raw_liquidations
    SET time_ms = ${BigInt(plan.timeMs)},
        time = to_timestamp(${plan.timeMs}::float8 / 1000.0),
        mark_px = ${plan.markPx}
    WHERE tid = ${row.tid} AND time_ms = ${row.time_ms}
  `;
  if (written > 0) {
    report.repaired += written;
    report.rows.push({ ...base, ...repaired, outcome: 'repaired' });
  } else {
    report.changed += 1;
    report.rows.push({ ...base, ...repaired, outcome: 'changed' });
  }
}

/** Whether the repair at start is on: it is, unless `LIQUIDATIONS_FUTURE_REPAIR_ENABLED=false`. */
export function futureRepairEnabled(): boolean {
  return enabledUnlessFalseEnv(SWITCH);
}

/**
 * The repair at start: once, after the migrations (the predeploy step) and before the
 * views that count the table start. It never throws: a failure is logged and the boot
 * goes on, the rows stay out of every window as they were.
 */
export async function runStartupFutureRepair(db: FutureRepairDb = prismaHistorical): Promise<FutureRepairReport | null> {
  if (!futureRepairEnabled()) {
    logDeduplicator.info(`Liquidations future-date repair off (${SWITCH}=false)`);
    return null;
  }
  try {
    const report = await repairFutureLiquidations(db, { apply: true, budgetMs: FUTURE_REPAIR_BUDGET_MS });
    logDeduplicator.info('Liquidations future-date repair done', {
      examined: report.examined,
      repaired: report.repaired,
      untouched: report.untouched,
      changed: report.changed,
      truncated: report.truncated,
      // The first few rows nothing explains, so an operator can look at them (the rest are counted).
      untouchedSample: report.rows.filter((row) => row.outcome === 'untouched').slice(0, 5).map((row) => ({ tid: row.tid, coin: row.coin, reason: row.reason })),
    });
    return report;
  } catch (error) {
    logDeduplicator.error('Liquidations future-date repair failed, the rows stay out of every window as before', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
