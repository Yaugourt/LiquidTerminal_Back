/**
 * Repair the raw_liquidations rows stored with a time and a mark price multiplied by a whole
 * number N (2 to 10): dated years ahead, they counted in every "since X" window. New rows are
 * repaired on arrival (repairLiquidation); this repairs the ones stored before that.
 *
 * The repair is the one the server runs by itself at start (LIQUIDATIONS_FUTURE_REPAIR_ENABLED, on by
 * default): src/services/liquidations/liquidations.future-repair.service.ts. This script runs it by hand,
 * with a limit of a million rows and a line per row. The rule is in src/utils/liquidation-repair.ts. A row for which
 * no single N fits is left untouched and listed. Safe to run twice: a repaired row no longer matches.
 *
 * Dry run by default. Usage:
 *   npx tsx scripts/repair-future-liquidations.ts            # report only
 *   npx tsx scripts/repair-future-liquidations.ts --apply    # write the repairs
 *
 * Reads HISTORICAL_DATABASE_URL from the environment.
 */
import 'dotenv/config';
import { prismaHistorical } from '../src/core/prisma.historical.service';
import { repairFutureLiquidations } from '../src/services/liquidations/liquidations.future-repair.service';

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

  const report = await repairFutureLiquidations(prismaHistorical, { apply, maxRows: 1_000_000 });
  console.log(`Rows dated in the future and more than a day after their ingestion: ${report.examined}`);

  const left: string[] = [];
  for (const row of report.rows) {
    const label = `tid ${row.tid} ${row.coin}`;
    if (row.outcome === 'untouched') {
      left.push(`${label}: ${row.reason}`);
      continue;
    }
    console.log(
      `${label}: N=${row.multiple} (${row.decidedBy}) time ${iso(row.timeMs)} -> ${iso(row.repairedTimeMs as number)}, ` +
        `time_ms ${row.timeMs} -> ${row.repairedTimeMs}, mark_px ${row.markPx} -> ${row.repairedMarkPx}` +
        (row.outcome === 'changed' ? ' (changed since the read, skipped)' : '')
    );
  }

  if (left.length > 0) {
    console.log(`Left untouched (${left.length}):`);
    for (const line of left) console.log(`  ${line}`);
  }
  console.log(apply ? `Repaired ${report.repaired} row(s).` : `Dry run: ${report.repaired} row(s) would be repaired. Re-run with --apply to write them.`);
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
