/**
 * Read the data indexer's liquidation list again for a chosen window and write it into
 * raw_liquidations, to repair a gap left by an outage of the live feed or a day damaged by an old
 * bug (a liquidator-only row stored where the priced row belonged, see count-lost-liquidation-twins).
 *
 * A dry run by default: it reads the provider (the credits are spent either way) and reports the
 * exact counts an apply would produce, without changing the table. `--apply` writes.
 *
 * Bounds: a window of at most 7 days, at most 400 pages, one second between pages, two retries per
 * page, three failed tries in a row end the pass. Nothing schedules this script and no route calls it.
 *
 * Usage (needs HISTORICAL_DATABASE_URL, HL_INDEXER_API_KEY and the rest of the back's environment):
 *   npm run liquidations:reread -- --from=2026-12-08T02:00:00Z --to=2026-12-08T09:00:00Z
 *   npm run liquidations:reread -- --from=2026-12-08T02:00:00Z --to=2026-12-08T09:00:00Z --apply
 *
 * Exit code: 0 the whole window was read, 1 a refusal or a failed pass, 2 the pass ended on a bound
 * (page cap): run it again with --to set to the "oldest row read" it prints.
 *
 * It prints the database host and the summary, never credentials.
 */
import 'dotenv/config';
import { parseRereadArguments, RereadSummary } from '../src/utils/liquidation-reread';
import { LiquidationRereadRefusedError } from '../src/errors/liquidationReread.errors';

/** Host only: never the user, the password or the database name. */
function describeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '(unparseable url)';
  }
}

function printSummary(summary: RereadSummary): void {
  const rows: [string, string | number][] = [
    ['pages read', summary.pagesRead],
    ['rows read', summary.rowsRead],
    ['rows outside the window (not written)', summary.rowsOutsideWindow],
    ['rows invalid (not written)', summary.rowsInvalid],
    ['distinct tids', summary.distinctTids],
    [summary.mode === 'apply' ? 'inserted' : 'would insert', summary.inserted],
    [summary.mode === 'apply' ? 'replaced (priced twin over a liquidator-only row)' : 'would replace', summary.replaced],
    ['skipped (already stored)', summary.skipped],
    ['estimated credits (2 + ceil(rows / 10) a call, derived)', summary.estimatedCredits],
    ['failed provider tries', summary.providerErrors],
    ['oldest row read', summary.oldestRowTime ?? '(none)'],
    ['ended', summary.endedAtWindowEnd ? 'at the window end, whole window read' : `on a bound or a failure: ${summary.stopReason}`],
  ];
  if (summary.error) rows.push(['database error', summary.error]);
  console.log('\nSummary');
  for (const [label, value] of rows) console.log(`  ${label.padEnd(58)} ${value}`);
}

async function main(): Promise<number> {
  const args = parseRereadArguments(process.argv.slice(2));
  const url = process.env.HISTORICAL_DATABASE_URL;
  if (!url) {
    console.error('HISTORICAL_DATABASE_URL is not set.');
    return 1;
  }
  if (!process.env.HL_INDEXER_API_KEY) {
    console.error('HL_INDEXER_API_KEY is not set.');
    return 1;
  }
  console.log(`Historical DB: ${describeHost(url)}`);
  console.log(`Window:        ${args.from.toISOString()} to ${args.to.toISOString()} (UTC, both ends included)`);
  console.log(`Mode:          ${args.apply ? 'APPLY (writes raw_liquidations)' : 'dry run (reads the provider, writes nothing)'}`);

  // Loaded only now: the client opens its Redis connections when it is imported, and the
  // repository builds the database pools, none of which a refused argument should cost.
  const { HLIndexerLiquidationsClient } = await import('../src/clients/hypedexer/rest/liquidations/liquidations.client');
  const { PrismaHistoricalLiquidationRepository } = await import('../src/repositories/prisma/prisma.historical.repository');
  const { LiquidationRereadService } = await import('../src/services/liquidations/liquidations.reread.service');

  const service = new LiquidationRereadService({
    client: HLIndexerLiquidationsClient.getInstance(),
    repository: new PrismaHistoricalLiquidationRepository(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const summary = await service.rereadWindow(args);
  printSummary(summary);

  if (summary.stopReason === 'page_cap') {
    console.error(`\nStopped on the page cap. Run again with --to=${summary.oldestRowTime} to read the rest.`);
    return 2;
  }
  if (!summary.endedAtWindowEnd) {
    console.error(`\nThe pass failed (${summary.stopReason}). What was read is written (idempotent): run it again.`);
    return 1;
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    if (error instanceof LiquidationRereadRefusedError) {
      console.error(`Refused (${error.code}): ${error.message}`);
    } else {
      console.error('Failed:', error instanceof Error ? error.message : String(error));
    }
    process.exit(1);
  });
