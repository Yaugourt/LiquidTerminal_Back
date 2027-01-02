import { TRADERS_DISTRIBUTION_TOPS, TRADERS_FILE_WINDOWS, TRADERS_NEAR_ZERO_USD, TRADERS_RESULT_EDGES, TRADERS_SIZE_CLASSES, type TradersFileWindow } from '../../constants/traders';
import type { TradersDistribution } from '../../contracts/traders/distribution';
import { blockNeedingAll, required } from '../perps/perps.overview';
import { hasTraded, type FileAccount } from './traders.file';
import { filePart, vaultsPart } from './traders.overview';
import type { FileRead, VaultsRead } from './traders.reads';

export interface TradersDistributionInput {
  file: FileRead | null;
  vaults: VaultsRead | null;
  now: number;
}

const share = (part: number, whole: number) => (whole > 0 ? part / whole : null);
const byWindow = <T>(make: (window: TradersFileWindow) => T) => Object.fromEntries(TRADERS_FILE_WINDOWS.map((w) => [w, make(w)])) as Record<TradersFileWindow, T>;

/** How concentrated `desc` (largest first, all above zero) is: the fewest that hold half, the share of the N largest. */
export function concentrationOf(desc: readonly number[]) {
  const total = desc.reduce((sum, v) => sum + v, 0);
  let half: number | null = null;
  let running = 0;
  const cumulative: number[] = [];
  for (let i = 0; i < desc.length; i += 1) {
    running += desc[i];
    cumulative.push(running);
    if (half === null && total > 0 && running >= total / 2) half = i + 1;
  }
  return { population: desc.length, total, half, tops: TRADERS_DISTRIBUTION_TOPS.map((top) => ({ top, share: top >= desc.length || total <= 0 ? null : cumulative[top - 1] / total })) };
}

/** The classes of a result: losses from the largest, exactly zero, gains to the largest. A result on an edge goes to the larger size. */
export function resultClasses() {
  const edges = TRADERS_RESULT_EDGES;
  const losses = [{ kind: 'loss' as const, min: null as number | null, max: -edges[edges.length - 1] as number | null }];
  for (let i = edges.length - 1; i > 0; i -= 1) losses.push({ kind: 'loss', min: -edges[i], max: -edges[i - 1] });
  losses.push({ kind: 'loss', min: -edges[0], max: 0 });
  const gains = [{ kind: 'gain' as const, min: 0 as number | null, max: edges[0] as number | null }];
  for (let i = 0; i < edges.length - 1; i += 1) gains.push({ kind: 'gain', min: edges[i], max: edges[i + 1] });
  gains.push({ kind: 'gain', min: edges[edges.length - 1], max: null });
  return [...losses, { kind: 'zero' as const, min: 0, max: 0 }, ...gains];
}

/** The index in `resultClasses()` of a result. */
export function resultClassIndex(result: number): number {
  const edges = TRADERS_RESULT_EDGES;
  const n = edges.length;
  if (result === 0) return n + 1;
  const size = Math.abs(result);
  let level = 0;
  while (level < n && size >= edges[level]) level += 1;
  // level 0: under the first edge; level n: the first edge or more of the last.
  return result < 0 ? n - level : n + 2 + level;
}

const medianOf = (asc: readonly number[]) => (asc.length === 0 ? null : asc.length % 2 === 1 ? asc[(asc.length - 1) / 2] : (asc[asc.length / 2 - 1] + asc[asc.length / 2]) / 2);

/** The Distribution for the reads given. Pure. */
export function buildTradersDistribution(input: TradersDistributionInput): TradersDistribution {
  const file = filePart(input.file, input.now);
  const vaults = vaultsPart(input.vaults);
  const digest = () => required(input.file).digest;
  const accounts = (): readonly FileAccount[] => digest().accounts;
  const traded = (w: TradersFileWindow) => accounts().filter((account) => account.windows[w].vlm > 0);

  const glance = blockNeedingAll([file], () => {
    const d = digest();
    const million = accounts().filter((account) => account.value >= 1_000_000);
    const value = million.reduce((sum, account) => sum + account.value, 0);
    return { listed: d.listed, valueListed: d.valueListed, median: d.median, mean: d.mean, atZero: d.atZero, neverTraded: { ...d.neverTraded, valueShare: share(d.neverTraded.value, d.valueListed) }, millionPlus: { accounts: million.length, value, accountShare: share(million.length, d.listed), valueShare: share(value, d.valueListed) } };
  });

  const sizes = blockNeedingAll(
    [file],
    () => {
      const d = digest();
      const vaultCounts = TRADERS_SIZE_CLASSES.map(() => 0);
      if (input.vaults) {
        for (const account of d.accounts) {
          if (!input.vaults.addresses.has(account.address)) continue;
          let i = TRADERS_SIZE_CLASSES.length - 1;
          while (i > 0 && account.value < TRADERS_SIZE_CLASSES[i].min) i -= 1;
          vaultCounts[i] += 1;
        }
      }
      return {
        classes: d.classes.map((entry, i) => ({
          key: entry.key,
          min: entry.min,
          max: entry.max,
          accounts: entry.accounts,
          value: entry.value,
          atZero: entry.atZero,
          accountShare: share(entry.accounts, d.listed),
          valueShare: share(entry.value, d.valueListed),
          neverTraded: entry.neverTraded,
          vaults: input.vaults ? vaultCounts[i] : null,
        })),
      };
    },
    [vaults]
  );

  const valuesOf = (list: readonly FileAccount[]) => list.map((account) => account.value).filter((v) => v > 0).sort((a, b) => b - a);
  const concentration = blockNeedingAll([file], () => ({
    value: concentrationOf(valuesOf(accounts())),
    valueTraded: concentrationOf(valuesOf(accounts().filter(hasTraded))),
    windows: byWindow((w) => {
      const list = traded(w);
      return {
        volume: concentrationOf(list.map((account) => account.windows[w].vlm).sort((a, b) => b - a)),
        gains: concentrationOf(list.map((account) => account.windows[w].pnl).filter((pnl) => pnl > 0).sort((a, b) => b - a)),
        losses: concentrationOf(list.map((account) => -account.windows[w].pnl).filter((loss) => loss > 0).sort((a, b) => b - a)),
      };
    }),
  }));

  const resultBySize = blockNeedingAll([file], () => {
    const d = digest();
    return { windows: byWindow((w) => ({ traded: d.windows.find((entry) => entry.window === w)?.traded ?? 0, classes: d.classes.map((entry) => ({ key: entry.key, ...entry.windows[w] })) })) };
  });

  const spread = blockNeedingAll([file], () => ({
    nearZeroUsd: TRADERS_NEAR_ZERO_USD,
    windows: byWindow((w) => {
      const results = traded(w).map((account) => account.windows[w].pnl).sort((a, b) => a - b);
      const classes = resultClasses().map((c) => ({ ...c, accounts: 0, sum: 0 }));
      for (const result of results) {
        const c = classes[resultClassIndex(result)];
        c.accounts += 1;
        c.sum += result;
      }
      return {
        traded: results.length,
        median: medianOf(results),
        nearZero: results.filter((result) => Math.abs(result) < TRADERS_NEAR_ZERO_USD).length,
        atZero: classes.find((c) => c.kind === 'zero')?.accounts ?? 0,
        classes,
      };
    }),
  }));

  return { glance, sizes, concentration, resultBySize, spread };
}

export const hasDistributionData = (answer: TradersDistribution): boolean => answer.glance.data !== null;
