import { LARGE_FLOOR_USD } from '../../constants/vaults';
import type { VaultsOverview } from '../../contracts/vaults/overview';
import { VAULTS_REASON } from '../../contracts/vaults/status';
import { makeBlock, pageOf } from './vaults.blocks';
import { SIZE_CLASSES, sizeKeyOf } from './vaults.classes';
import { listPart, readingsPart, readSetOf } from './vaults.directory';
import { hlpHistory, hlpLedgerPart, hlpPart, type VaultsInputs } from './vaults.inputs';
import { shareOf, usd } from './vaults.numbers';
import { flowWindow, gainWindow, median, readRowsOf, readSet, resultRows, totalOf, withShare } from './vaults.panels';
import { valueOf } from './vaults.reading';

const LARGEST = 10;

export function buildOverview(inputs: VaultsInputs): VaultsOverview {
  const { directory, now } = inputs;
  const list = listPart(directory, now);
  const hlp = hlpPart(inputs);
  const readings = readingsPart(directory ? readSetOf(directory) : [], now);
  const noted = (flag: (reason: string) => void) => {
    const set = readSet(directory!);
    if (set.read < set.expected) flag(VAULTS_REASON.READINGS_INCOMPLETE);
    return set;
  };
  const blocks = {
    glance: makeBlock([list, hlp], [], () => {
      const hlpUsd = valueOf(inputs.hlp!.data);
      const total = usd(hlpUsd + directory!.openUsd);
      const ten = totalOf(directory!.open.slice(0, LARGEST));
      return {
        totalUsd: total,
        hlp: { usd: hlpUsd, share: shareOf(hlpUsd, total), innerVaults: inputs.hlp!.data.inner.length },
        userVaults: { usd: directory!.openUsd, open: directory!.open.length },
        topTen: { usd: ten.usd, shareOfUserVaults: shareOf(ten.usd, directory!.openUsd) },
      };
    }),
    hlp: makeBlock([hlp], [hlpLedgerPart(inputs)], (flag) => {
      if (inputs.hlpLedger?.data.cut) flag(VAULTS_REASON.LEDGER_CUT);
      return hlpHistory(inputs.hlp!, inputs.hlpLedger);
    }),
    sizes: makeBlock([list], [], () => {
      const { open, openUsd } = directory!;
      const large = totalOf(open.filter((row) => row.value >= LARGE_FLOOR_USD));
      return {
        open: open.length,
        worth10k: { ...large, shareOfVaults: shareOf(large.vaults, open.length) },
        classes: SIZE_CLASSES.map(({ key, fromUsd }) => ({ key, fromUsd, ...withShare(open.filter((row) => sizeKeyOf(row.value) === key), openUsd) })),
      };
    }),
    flows: makeBlock([list, readings], [], (flag) => {
      const rows = readRowsOf(directory!);
      return { set: noted(flag), windows: { day: flowWindow(rows, 'day'), week: flowWindow(rows, 'week'), month: flowWindow(rows, 'month') } };
    }),
    gains: makeBlock([list, readings], [], (flag) => {
      const rows = readRowsOf(directory!);
      return { set: noted(flag), windows: { day: gainWindow(rows, 'day'), week: gainWindow(rows, 'week'), month: gainWindow(rows, 'month') } };
    }),
    results: makeBlock([list, readings], [], (flag) => {
      const rows = readRowsOf(directory!);
      return { set: noted(flag), hoursBetweenPoints: median(rows.flatMap(({ reading }) => (reading.monthFall ? [reading.monthFall.hours] : []))), rows: resultRows(rows) };
    }),
    largest: makeBlock([list], [readingsPart(directory?.open.slice(0, LARGEST) ?? [], now)], (flag) => {
      const rows = directory!.open.slice(0, LARGEST);
      if (rows.some((row) => row.reading === null)) flag(VAULTS_REASON.READINGS_INCOMPLETE);
      return {
        rows: rows.map(({ address, name, leader, value, createdAt, gains, reading }) => ({
          address,
          name,
          leader,
          valueUsd: value,
          createdAt,
          depositsOpen: reading?.depositsOpen ?? null,
          leaderShare: reading?.leaderShare ?? null,
          netFlow30dUsd: reading?.windows.month?.flow ?? null,
          gain30dUsd: gains!.month,
          return30d: reading?.windows.month?.ret ?? null,
          returnReason: reading ? (reading.windows.month ? reading.windows.month.why : VAULTS_REASON.NO_SERIES) : VAULTS_REASON.READINGS_NO_DATA,
        })),
      };
    }),
  };
  return { page: pageOf(blocks, directory?.fileAt ?? null), ...blocks };
}
