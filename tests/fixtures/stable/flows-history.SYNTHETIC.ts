/**
 * The answers of GET /stablecoins/flows/history, built by the real service from SYNTHETIC hours: every figure is made up, the
 * table held no real history when these were written. Rewrite: see `flows-history.SYNTHETIC.write.ts`.
 */
import { HOUR_MS } from '../../../src/constants/stable';
import type { StableFlowKeptHour } from '../../../src/repositories/prisma/stable-flow-hourly.repository';
import { StableFlowsHistoryService, type StableFlowsHistoryDeps } from '../../../src/services/stable/stable.flows-history.service';

export const NOW = Date.UTC(2027, 0, 12, 12, 34);
const FIRST = Date.UTC(2027, 0, 1, 14);
/** Five hours of 4 Jan and the whole of 6 Jan were not read. */
const GAPS: [number, number][] = [
  [Date.UTC(2027, 0, 4, 9), Date.UTC(2027, 0, 4, 14)],
  [Date.UTC(2027, 0, 6), Date.UTC(2027, 0, 7)],
];

/** One row a whole hour, the running one never. */
export const syntheticHours = (): StableFlowKeptHour[] => {
  const rows: StableFlowKeptHour[] = [];
  for (let hourMs = FIRST, i = 0; hourMs + HOUR_MS <= NOW; hourMs += HOUR_MS, i += 1) {
    if (GAPS.some(([from, to]) => hourMs >= from && hourMs < to)) continue;
    const inUsd = 400_000 + ((i * 7_919) % 23) * 31_250.25;
    const outUsd = 300_000 + ((i * 6_571) % 29) * 27_500.5;
    rows.push({ hourMs, inUsd, inCredits: 40 + ((i * 13) % 17), linkedUsd: inUsd / 4, outUsd, outSends: 25 + ((i * 11) % 13) });
  }
  return rows;
};

export const depsOf = (rows: () => StableFlowKeptHour[] = syntheticHours): StableFlowsHistoryDeps => ({
  hours: async (fromMs, limit) => rows().filter(({ hourMs }) => hourMs >= fromMs).slice(0, limit),
  enabled: () => true,
  now: () => NOW,
});

const answer = async (deps: StableFlowsHistoryDeps): Promise<string> => (await new StableFlowsHistoryService(deps).history()).json;

export const FIXTURES: { file: string; make: () => Promise<string> }[] = [
  { file: 'flows-history.SYNTHETIC.ok.json', make: () => answer(depsOf()) },
  { file: 'flows-history.SYNTHETIC.empty.json', make: () => answer(depsOf(() => [])) },
  { file: 'flows-history.SYNTHETIC.off.json', make: () => answer({ ...depsOf(), enabled: () => false }) },
  {
    file: 'flows-history.SYNTHETIC.down.json',
    make: () =>
      answer({
        ...depsOf(),
        hours: async () => {
          throw new Error('no database');
        },
      }),
  },
];
