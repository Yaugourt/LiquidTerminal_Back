import { LARGE_FLOOR_USD, LEADER_FLOOR_USD, LEADER_MINIMUM_SHARE, READ_FLOOR_USD } from '../../constants/vaults';
import { VAULTS_REASON, type VaultsBlock } from '../../contracts/vaults/status';
import type { UserVaultRow, VaultsUserVaults } from '../../contracts/vaults/user-vaults';
import type { UserVaultsQuery } from '../../schemas/vaults.schema';
import { makeBlock, pageOf } from './vaults.blocks';
import { AGE_CLASSES, ageDays, ageKeyOf, GAIN_CLASSES, LEADER_SHARE_CLASSES, sizeKeyOf } from './vaults.classes';
import { listPart, readingsPart, readSetOf, type Directory, type DirectoryRow } from './vaults.directory';
import { cohortsOf } from './vaults.cohorts';
import type { VaultsInputs } from './vaults.inputs';
import { fraction, shareOf, sumOf, usd } from './vaults.numbers';
import { createdWithin, flowWindow, gainWindow, median, readRowsOf, readSet, totalOf, withShare } from './vaults.panels';

const LEADERS_SHOWN = 8;
const GAIN_FLOORS = [READ_FLOOR_USD, LARGE_FLOOR_USD, 1_000, 0];

type Panels = Omit<VaultsUserVaults, 'page' | 'table'>;

/** Everything the parameters do not change. */
export function buildUserPanels(inputs: VaultsInputs): Panels {
  const { directory, now } = inputs;
  const list = listPart(directory, now);
  const readings = readingsPart(directory ? readSetOf(directory) : [], now);
  const incomplete = (flag: (reason: string) => void): void => {
    const set = readSet(directory!);
    if (set.read < set.expected) flag(VAULTS_REASON.READINGS_INCOMPLETE);
  };
  return {
    glance: makeBlock([list], [], () => {
      const { open, openUsd, readAt } = directory!;
      const top = (count: number) => {
        const { usd: held } = totalOf(open.slice(0, count));
        return { usd: held, share: shareOf(held, openUsd) };
      };
      const large = open.filter((row) => row.value >= LARGE_FLOOR_USD);
      const ages = (rows: readonly DirectoryRow[]) => median(rows.map((row) => ageDays(row.createdAt, readAt)));
      const created = open.map((row) => row.createdAt).sort((a, b) => a - b);
      return {
        open: open.length,
        usd: openUsd,
        empty: open.filter((row) => row.value === 0).length,
        worth10k: withShare(large, openUsd),
        topTen: top(10),
        topFifty: top(50),
        topHundred: top(100),
        concentration: concentrationOf(open, openUsd),
        medianAgeDays: ages(open),
        medianAgeDaysWorth10k: ages(large),
        newestCreatedAt: created[created.length - 1] ?? null,
        oldestCreatedAt: created[0] ?? null,
      };
    }),
    read: makeBlock([list, readings], [], (flag) => {
      incomplete(flag);
      const rows = readRowsOf(directory!);
      const set = readSet(directory!);
      const window = (name: 'day' | 'week' | 'month') => {
        const { netUsd, in: into, out } = flowWindow(rows, name);
        const { netUsd: netGain, gained, lost } = gainWindow(rows, name);
        return { flow: { netUsd, in: into, out }, gain: { netUsd: netGain, gained, lost } };
      };
      return {
        set,
        windows: { day: window('day'), week: window('week'), month: window('month') },
        depositsOff: withShare(rows.filter((row) => !row.reading.depositsOpen), set.usd),
        depositsOn: withShare(rows.filter((row) => row.reading.depositsOpen), set.usd),
      };
    }),
    ages: makeBlock([list], [], () => {
      const { open, openUsd, readAt } = directory!;
      return {
        classes: AGE_CLASSES.map(({ key }) => ({ key, ...withShare(open.filter((row) => ageKeyOf(ageDays(row.createdAt, readAt)) === key), openUsd) })),
        underOneYear: withShare(createdWithin(open, 365, readAt), openUsd),
      };
    }),
    cohorts: makeBlock([list], [], () => cohortsOf(directory!)),
    leaderShares: makeBlock([list, readings], [], (flag) => {
      incomplete(flag);
      const rows = readRowsOf(directory!);
      const held = readSet(directory!).usd;
      const keyOf = (share: number) => LEADER_SHARE_CLASSES.find(({ under }) => share < under)?.key;
      return {
        read: rows.length,
        classes: LEADER_SHARE_CLASSES.map(({ key }) => ({ key, ...withShare(rows.filter((row) => keyOf(row.reading.leaderShare) === key), held) })),
        atMinimum: withShare(rows.filter((row) => row.reading.leaderShare <= LEADER_MINIMUM_SHARE), held),
        overHalf: withShare(rows.filter((row) => row.reading.leaderShare > 0.5), held),
      };
    }),
    gains: makeBlock([list], [], () => ({ floors: GAIN_FLOORS.map((floor) => gainsFrom(directory!, floor)) })),
    leaders: makeBlock([list], [], () => {
      const byLeader = new Map<string, { vaults: number; value: number }>();
      for (const { leader, value } of directory!.open) {
        const seen = byLeader.get(leader) ?? { vaults: 0, value: 0 };
        byLeader.set(leader, { vaults: seen.vaults + 1, value: seen.value + value });
      }
      const several = [...byLeader]
        .map(([leader, seen]) => ({ leader, ...seen }))
        .filter(({ vaults, value }) => vaults >= 2 && value >= LEADER_FLOOR_USD)
        .sort((a, b) => b.value - a.value || (a.leader < b.leader ? -1 : 1));
      return {
        leaders: byLeader.size,
        floorUsd: LEADER_FLOOR_USD,
        several: { leaders: several.length, vaults: sumOf(several, (row) => row.vaults), usd: usd(sumOf(several, (row) => row.value)) },
        mostVaults: several.reduce((most, row) => Math.max(most, row.vaults), 0),
        rows: several.slice(0, LEADERS_SHOWN).map(({ leader, vaults, value }) => ({ leader, vaults, usd: usd(value) })),
      };
    }),
  };
}

/** Ranks a tenth of a decade apart at most: enough for a curve, and the answer does not grow with the list. */
const RANKS_PER_DECADE = 10;

/** The share of the value the `n` largest vaults hold, for ranks from 1 to all of them. `open` comes largest first. */
export function concentrationOf(open: readonly { value: number }[], openUsd: number): [number, number][] {
  if (openUsd <= 0) return [];
  const last = open.length;
  const steps = Math.ceil(Math.log10(last) * RANKS_PER_DECADE);
  const ranks = new Set([...Array.from({ length: steps }, (_, step) => Math.round(10 ** (step / RANKS_PER_DECADE))), last]);
  const curve: [number, number][] = [];
  let held = 0;
  open.forEach((row, index) => {
    held += row.value;
    if (ranks.has(index + 1)) curve.push([index + 1, fraction(Math.min(1, held / openUsd))]);
  });
  return curve;
}

function gainsFrom(directory: Directory, floorUsd: number) {
  const gains = directory.open.filter((row) => row.value >= floorUsd).map((row) => row.gains!.allTime);
  const total = (list: readonly number[]) => ({ vaults: list.length, usd: usd(sumOf(list, (gain) => gain)) });
  const keyOf = (gain: number) => GAIN_CLASSES.find(({ has }) => has(gain))!.key;
  return {
    floorUsd,
    vaults: gains.length,
    netUsd: total(gains).usd,
    gained: total(gains.filter((gain) => gain > 0)),
    lost: total(gains.filter((gain) => gain < 0)),
    classes: GAIN_CLASSES.map(({ key }) => ({ key, ...total(gains.filter((gain) => keyOf(gain) === key)) })),
  };
}

const SORT_VALUE: Record<UserVaultsQuery['sort'], (row: DirectoryRow, window: UserVaultsQuery['window']) => number | string | null> = {
  value: (row) => row.value,
  name: (row) => row.name.toLowerCase(),
  gain: (row, window) => row.gains?.[window] ?? null,
  gainAll: (row) => row.gains?.allTime ?? null,
  return: (row, window) => row.reading?.windows[window]?.ret ?? null,
  netFlow: (row, window) => row.reading?.windows[window]?.flow ?? null,
  leaderShare: (row) => row.reading?.leaderShare ?? null,
  // Descending is the oldest first.
  age: (row) => -row.createdAt,
};

/** One page of the table: filtered and sorted here, so a list of thousands never leaves the server whole. */
export function buildUserTable(inputs: VaultsInputs, query: UserVaultsQuery): VaultsUserVaults['table'] {
  const { directory, now } = inputs;
  const { page, limit, window, sort, order } = query;
  let shown: DirectoryRow[] = [];
  const build = (): VaultsUserVaults['table']['data'] => {
    const text = query.q.toLowerCase();
    const matches = (row: DirectoryRow): boolean =>
      (!query.leader || row.leader === query.leader) &&
      (!query.size || sizeKeyOf(row.value) === query.size) &&
      (!query.age || ageKeyOf(ageDays(row.createdAt, directory!.readAt)) === query.age) &&
      (!query.read || (row.reading !== null && row.value >= READ_FLOOR_USD)) &&
      (!query.deposits || (row.reading !== null && !row.closed && row.reading.depositsOpen === (query.deposits === 'on'))) &&
      (text === '' || row.name.toLowerCase().includes(text) || row.address.includes(text) || row.leader.includes(text));
    const open = directory!.open.filter(matches);
    const rows = query.closed && !query.read && !query.deposits ? [...open, ...directory!.closed.filter(matches)] : open;
    const direction = order === 'asc' ? 1 : -1;
    const tie = (a: DirectoryRow, b: DirectoryRow): number => b.value - a.value || (a.address < b.address ? -1 : 1);
    const keyed = rows.map((row) => ({ row, key: SORT_VALUE[sort](row, window) }));
    // A row without the figure goes last, whatever the order.
    keyed.sort((a, b) => {
      if (a.key === null || b.key === null) return a.key === b.key ? tie(a.row, b.row) : a.key === null ? 1 : -1;
      return (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * direction || tie(a.row, b.row);
    });
    const start = (page - 1) * limit;
    shown = keyed.slice(start, start + limit).map(({ row }) => row);
    return { window, sort, order, page, limit, openMatches: open.length, hasMore: rows.length > start + limit, rows: shown.map((row) => tableRow(row, window)) };
  };
  const block = makeBlock([listPart(directory, now)], [], build);
  return withReadings(block, shown, now);
}

/** The read times of the rows shown that have their own reading are part of the block's. */
function withReadings<T>(block: VaultsBlock<T>, rows: readonly DirectoryRow[], now: number): VaultsBlock<T> {
  const part = readingsPart(rows, now);
  if (!part.present || block.readAt === null || block.readTo === null) return block;
  return {
    ...block,
    status: part.stale ? 'stale' : block.status,
    readAt: Math.min(block.readAt, ...part.times),
    readTo: Math.max(block.readTo, ...part.times),
    reasons: [...new Set([...block.reasons, ...part.reasons])],
  };
}

function tableRow({ address, name, leader, value, createdAt, closed, gains, reading }: DirectoryRow, window: UserVaultsQuery['window']): UserVaultRow {
  const figures = reading?.windows[window] ?? null;
  return {
    address,
    name,
    leader,
    valueUsd: value,
    createdAt,
    closed,
    gainUsd: gains?.[window] ?? null,
    gainSinceCreationUsd: gains?.allTime ?? null,
    reading:
      reading && !closed
        ? {
            readAt: reading.readAt,
            netFlowUsd: figures?.flow ?? null,
            return: figures?.ret ?? null,
            returnReason: figures ? figures.why : VAULTS_REASON.NO_SERIES,
            leaderShare: reading.leaderShare,
            depositsOpen: reading.depositsOpen,
          }
        : null,
  };
}

export function buildUserVaults(inputs: VaultsInputs, panels: Panels, query: UserVaultsQuery): VaultsUserVaults {
  const { glance, read, ages, cohorts, leaderShares, gains, leaders } = panels;
  const blocks = { glance, read, ages, cohorts, leaderShares, table: buildUserTable(inputs, query), gains, leaders };
  return { page: pageOf(blocks, inputs.directory?.fileAt ?? null), ...blocks };
}
