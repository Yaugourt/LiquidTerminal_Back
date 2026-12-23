/**
 * Repair the raw_liquidations rows stored with a time and a mark price multiplied by a whole
 * number N (2 to 10): dated years ahead, they counted in every "since X" window. New rows are
 * repaired on arrival (repairLiquidation); this repairs the ones stored before that.
 *
 * Takes the rows whose `time` is later than their `ingested_at` plus one day, and divides `time`,
 * `time_ms` and (by the rule of markPxAfterMultiple) `mark_px`. The decision is in
 * src/utils/liquidation-repair.ts. `raw_data` is the provider's payload and is left as received.
 * A row for which no single N fits is left untouched and listed. Safe to run twice: a repaired
 * row no longer matches.
 *
 * Dry run by default. Usage:
 *   npx tsx scripts/repair-future-liquidations.ts            # report only
 *   npx tsx scripts/repair-future-liquidations.ts --apply    # write the repairs
 *
 * Reads HISTORICAL_DATABASE_URL from the environment.
 */
import 'dotenv/config';
import { prismaHistorical } from '../src/core/prisma.historical.service';
import { planFutureRowRepair, type StoredLiquidation } from '../src/utils/liquidation-repair';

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

/** host/dbname only, never credentials */
function describeTarget(url: string | undefined): string {
  if (!url) return '(unset)';
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return '(unparseable url)';
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

async function main(): Promise<number> {
  const apply = process.argv.includes('--apply');
  console.log(`Historical DB: ${describeTarget(process.env.HISTORICAL_DATABASE_URL)}`);
  console.log(`Mode:          ${apply ? 'APPLY' : 'dry run'}`);

  const rows = await prismaHistorical.$queryRaw<CandidateRow[]>`
    SELECT tid, coin, time_ms, mark_px, fill_px_vwap,
           (extract(epoch FROM ingested_at) * 1000)::float8 AS ingested_at_ms,
           raw_data->>'time' AS raw_time
    FROM raw_liquidations
    WHERE time > ingested_at + interval '1 day'
    ORDER BY tid
  `;
  console.log(`Rows dated more than a day after their ingestion: ${rows.length}`);

  let repaired = 0;
  const left: string[] = [];
  for (const row of rows) {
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
    const label = `tid ${stored.tid} ${stored.coin}`;
    if (plan.kind === 'untouched') {
      left.push(`${label}: ${plan.reason}`);
      continue;
    }
    console.log(
      `${label}: N=${plan.multiple} (${plan.decidedBy}) time ${iso(stored.timeMs)} -> ${iso(plan.timeMs)}, ` +
        `time_ms ${stored.timeMs} -> ${plan.timeMs}, mark_px ${stored.markPx} -> ${plan.markPx}`
    );
    if (apply) {
      // The old time_ms in the WHERE keeps a row that changed since the read from being overwritten.
      const done = await prismaHistorical.$executeRaw`
        UPDATE raw_liquidations
        SET time_ms = ${BigInt(plan.timeMs)},
            time = to_timestamp(${plan.timeMs}::float8 / 1000.0),
            mark_px = ${plan.markPx}
        WHERE tid = ${row.tid} AND time_ms = ${row.time_ms}
      `;
      repaired += done;
    } else {
      repaired += 1;
    }
  }

  if (left.length > 0) {
    console.log(`Left untouched (${left.length}):`);
    for (const line of left) console.log(`  ${line}`);
  }
  console.log(apply ? `Repaired ${repaired} row(s).` : `Dry run: ${repaired} row(s) would be repaired. Re-run with --apply to write them.`);
  return 0;
}

main()
  .then(async (code) => {
    await prismaHistorical.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error('Repair failed:', error instanceof Error ? error.message : error);
    await Promise.allSettled([prismaHistorical.$disconnect()]);
    process.exit(1);
  });
