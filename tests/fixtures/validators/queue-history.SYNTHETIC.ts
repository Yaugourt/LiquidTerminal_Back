/**
 * The answers of GET /validators/queue/history, built by the real service from SYNTHETIC days: every figure is made up, the
 * table held no real history when these were written. Rewrite: see `queue-history.SYNTHETIC.write.ts`.
 */
import { DAY_MS, HOUR_MS } from '../../../src/constants/validators';
import type { ValidatorQueueDayRow } from '../../../src/repositories/prisma/daily-records.repository';
import { ValidatorsQueueHistoryService, type ValidatorsQueueHistoryDeps } from '../../../src/services/validators/validators.queue-history.service';

export const NOW = Date.UTC(2027, 0, 20, 12, 34);
const FIRST = Date.UTC(2027, 0, 1);

/** One row a UTC day up to the running one; 9 Jan was not read. */
export const syntheticDays = (): ValidatorQueueDayRow[] => {
  const rows: ValidatorQueueDayRow[] = [];
  for (let at = FIRST, i = 0; at <= NOW; at += DAY_MS, i += 1) {
    if (at === Date.UTC(2027, 0, 9)) continue;
    const queuedHype = 1_200_000 + ((i * 7_919) % 19) * 41_250.5;
    rows.push({ day: new Date(at).toISOString().slice(0, 10), queuedHype, withdrawals: 600 + ((i * 13) % 71), addresses: 500 + ((i * 11) % 53), next24hHype: queuedHype / 8, readAt: at + HOUR_MS / 6 });
  }
  return rows;
};

export const depsOf = (rows: () => ValidatorQueueDayRow[] = syntheticDays): ValidatorsQueueHistoryDeps => ({
  days: async (from, limit) => rows().filter(({ day }) => day >= from).slice(0, limit),
  enabled: () => true,
  now: () => NOW,
});

const answer = async (deps: ValidatorsQueueHistoryDeps): Promise<string> => (await new ValidatorsQueueHistoryService(deps).history()).json;

export const FIXTURES: { file: string; make: () => Promise<string> }[] = [
  { file: 'queue-history.SYNTHETIC.ok.json', make: () => answer(depsOf()) },
  { file: 'queue-history.SYNTHETIC.empty.json', make: () => answer(depsOf(() => [])) },
  { file: 'queue-history.SYNTHETIC.off.json', make: () => answer({ ...depsOf(), enabled: () => false }) },
  {
    file: 'queue-history.SYNTHETIC.down.json',
    make: () =>
      answer({
        ...depsOf(),
        days: async () => {
          throw new Error('no database');
        },
      }),
  },
];
