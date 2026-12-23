/**
 * Count, per UTC day, the liquidator-only rows of raw_liquidations that have no priced row for the
 * same (hash, liquidated user, coin): the candidates whose priced twin was lost. A lone
 * liquidator-only row can also be genuine (the indexer sends some without a priced row; about one
 * tid in ten in the pages read on 2026-12-08), so the count is an upper bound of what a backfill
 * pass can repair.
 *
 * The data indexer's REST list returns two rows under one tid for most liquidations, a priced row
 * and a liquidator-only one (no side, zero size and notional), either first. The writers used to
 * keep whichever came first, so a liquidator-only row could sit where the priced row belonged, and
 * the stats leave it out. Since the writers replace such a row by a priced row of the same tid, a
 * backfill pass over a listed day repairs it.
 *
 * Read only by nature: the session is opened read-only, nothing is written and there is no
 * --apply. It prints the database host, never credentials.
 *
 * Usage (needs HISTORICAL_DATABASE_URL):
 *   npx tsx scripts/count-lost-liquidation-twins.ts            # last 30 days
 *   npx tsx scripts/count-lost-liquidation-twins.ts --days=7
 *
 * Rows whose priced twin lies on the other side of the window's start are counted as lost: only
 * the first day of the window can be off, by a few rows.
 */
import 'dotenv/config';
import { Pool } from 'pg';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 400;

interface DayCount {
  day: string;
  empty_rows: number;
  without_priced_twin: number;
}

/** Host only: never the user, the password or the database name. */
function describeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '(unparseable url)';
  }
}

/** `--days=N` (or `--days N`), a whole number from 1 to MAX_DAYS. */
function parseDays(argv: string[]): number {
  const index = argv.findIndex((arg) => arg === '--days' || arg.startsWith('--days='));
  if (index === -1) return DEFAULT_DAYS;
  const raw = argv[index].includes('=') ? argv[index].split('=')[1] : argv[index + 1];
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new Error(`--days must be a whole number from 1 to ${MAX_DAYS}`);
  }
  return days;
}

async function main(): Promise<number> {
  const url = process.env.HISTORICAL_DATABASE_URL;
  if (!url) {
    console.error('HISTORICAL_DATABASE_URL is not set.');
    return 1;
  }
  const days = parseDays(process.argv.slice(2));
  console.log(`Historical DB: ${describeHost(url)}`);
  console.log(`Window:        last ${days} days (UTC days)`);
  console.log('Mode:          read only');

  // Read-only at the session level, and a ceiling on the statement: it scans the window once.
  const pool = new Pool({
    connectionString: url,
    max: 1,
    options: '-c default_transaction_read_only=on -c statement_timeout=600000',
  });
  try {
    // The priced flag is the rule of the stats (`liquidationEvents`): a side or a notional above 0.
    const { rows } = await pool.query<DayCount>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day,
              count(*)::int AS empty_rows,
              (count(*) FILTER (WHERE NOT has_priced_twin))::int AS without_priced_twin
       FROM (
         SELECT (time AT TIME ZONE 'UTC')::date AS day,
                priced,
                bool_or(priced) OVER (PARTITION BY hash, liquidated_user, coin) AS has_priced_twin
         FROM (
           SELECT time, hash, liquidated_user, coin,
                  (liq_dir IS NOT NULL OR notional_total > 0) AS priced
           FROM raw_liquidations
           WHERE time >= now() - make_interval(days => $1)
         ) window_rows
       ) flagged
       WHERE NOT priced
       GROUP BY day
       ORDER BY day`,
      [days]
    );

    console.log('\nday         liquidator-only rows   without a priced twin (candidates)');
    let total = 0;
    for (const row of rows) {
      total += row.without_priced_twin;
      console.log(`${row.day}  ${String(row.empty_rows).padStart(20)}   ${String(row.without_priced_twin).padStart(21)}`);
    }
    console.log(`\nCandidates whose priced twin was lost, over ${days} days: ${total}`);
    console.log('A backfill pass over a listed day, once the fix is deployed, replaces them (see the pull request notes).');
    return 0;
  } finally {
    await pool.end();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error('Failed:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
