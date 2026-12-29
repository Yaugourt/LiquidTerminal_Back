/**
 * Reads the stake of every validator on the days before our own record began (validator_register_day, 23 Dec 2026) from the
 * data provider's history, and writes them into validator_stake_day. It feeds the charts over time of the Validators pages.
 *
 * PAID, once: 6 credits a day of the past by the provider's price rule (2 a call, 1 per 10 of 40 rows), 2,190 for a year of
 * days, about 315 for one day a week. Not measured: the first call says the real price, and a dearer one ends the run.
 *
 * By default a DRY RUN: it calls nothing, writes nothing, and prints the calls and the credits an apply would make. With
 * HISTORICAL_DATABASE_URL set it reads which days are stored already, and leaves them out of the count.
 *
 * Nothing schedules this script, no route calls it and the server never loads it.
 *
 *   npm run validators:backfill                                     what a year of days would cost
 *   npm run validators:backfill -- --step-days=7                    the same, one day a week
 *   npm run validators:backfill -- --days=1 --apply --max-credits=6      one call, to see the shape and the real price
 *   npm run validators:backfill -- --apply --max-credits=2190       the whole of it
 *
 * --max-credits is required to apply. It counts every run made with the same progress file (--progress=<file>), and nothing
 * raises it above 2,500. The run goes from the newest day to the oldest and can be cut at any time: run it again and it asks
 * only the days still missing. The progress file (never committed) holds the credits spent and the days that gave nothing.
 *
 * Exit code: 0 nothing left to ask, 1 a refusal or a failure, 2 stopped before the end (it says why).
 */
import 'dotenv/config';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import {
  BACKFILL_CEILING,
  BACKFILL_ROWS,
  BackfillRefusedError,
  daysToAsk,
  NO_PROGRESS,
  parseBackfillArguments,
  planOf,
  runBackfill,
  type BackfillProgress,
  type BackfillStop,
} from '../src/services/validators/validators.backfill';

const DAY_MS = 86_400_000;
const WHY: Record<BackfillStop, string> = {
  done: 'every day was asked',
  history_start: 'five days in a row gave nothing: the history of the provider starts later',
  ceiling: 'the next call could pass --max-credits',
  price: 'a call was billed more than expected: if that price is accepted, run again with --call-credits=<price>',
  too_many_validators: `a day has ${BACKFILL_ROWS} validators or more: BACKFILL_ROWS must be raised, some could be missing`,
  failures: 'three calls in a row failed',
};

function loadProgress(file: string): BackfillProgress {
  return existsSync(file) ? { ...NO_PROGRESS, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<BackfillProgress>) } : NO_PROGRESS;
}
/** Written beside and renamed: a run cut in the middle of a write leaves the file as it was. */
function saveProgress(file: string, progress: BackfillProgress): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(progress, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

async function main(): Promise<number> {
  const args = parseBackfillArguments(process.argv.slice(2));
  const now = Date.now();
  const file = resolve(args.progress);
  const progress = loadProgress(file);
  const url = process.env.HISTORICAL_DATABASE_URL;
  if (args.apply && !url) throw new BackfillRefusedError('HISTORICAL_DATABASE_URL is not set.');
  if (args.apply && !process.env.HL_INDEXER_API_KEY) throw new BackfillRefusedError('HL_INDEXER_API_KEY is not set.');

  // Loaded only when there is a database: building the repository opens its pools.
  const repository = url ? new (await import('../src/repositories/prisma/validator-stake-day.repository')).ValidatorStakeDayRepository() : null;
  const known = repository ? await repository.knownDays(new Date(now - (args.days + 1) * DAY_MS).toISOString().slice(0, 10)) : [];
  const { days, calls, credits } = planOf(daysToAsk(args, known, progress, now), args.callCredits);

  console.log(`Mode:            ${args.apply ? 'APPLY (spends credits, writes validator_stake_day)' : 'dry run (calls nothing, writes nothing)'}`);
  console.log(`Database:        ${url ? `${new URL(url).host}, ${known.length} days known in the window` : 'not given: no day is counted as known'}`);
  console.log(`Already spent:   ${progress.spent} credits in ${progress.calls} calls (${file})`);
  console.log(`Days to ask:     ${calls}${calls > 0 ? `, from ${days[0]} back to ${days[calls - 1]}, one in ${args.stepDays}` : ''}`);
  console.log(`Calls:           ${calls}`);
  console.log(`Credits:         ${credits} at most, ${args.callCredits} a call (computed by the price rule, not measured)`);
  console.log(`Ceiling:         ${args.maxCredits ?? `none given (needed to apply, ${BACKFILL_CEILING} at most)`}`);
  if (args.maxCredits !== null && progress.spent + credits > args.maxCredits) console.log(`                 it would stop after ${Math.max(0, Math.floor((args.maxCredits - progress.spent) / args.callCredits))} calls`);
  if (!args.apply || calls === 0) return 0;

  const { ValidatorHistoryClient } = await import('../src/clients/hypedexer/rest/info/validator-history.client');
  const client = new ValidatorHistoryClient();
  const summary = await runBackfill(days, { maxCredits: args.maxCredits as number, callCredits: args.callCredits }, progress, {
    read: (startTime, endTime, limit) => client.read(startTime, endTime, limit),
    save: (day) => repository!.save(day),
    keep: async (next) => saveProgress(file, next),
    sleep: (ms) => new Promise((wake) => setTimeout(wake, ms)),
    say: (line) => console.log(line),
  });
  console.log(`\nStopped: ${WHY[summary.stop]}`);
  console.log(`Asked ${summary.asked} days: ${summary.stored} stored, ${summary.empty} empty, ${summary.failed} failed. ${summary.spent} credits spent, ${summary.progress.spent} in all.`);
  if (summary.validators) console.log(`Validators in a stored day: ${summary.validators.least} to ${summary.validators.most}. A sudden drop would mean an incomplete reading.`);
  if (summary.stop === 'failures') return 1;
  return summary.stop === 'done' || summary.stop === 'history_start' ? (summary.failed > 0 ? 2 : 0) : 2;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error instanceof BackfillRefusedError ? `Refused: ${error.message}` : `Failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
