import {
  BOOKS_CADENCE,
  COUNTED_SYMBOLS,
  COUNTED_TRADES,
  COUNTED_USD,
  DAYS_CADENCE,
  DAY_MS,
  DETAILS_CADENCE,
  FLOWS_CADENCE,
  HIP3_CADENCE,
  HOLDERS_CADENCE,
  HOURS_CADENCE,
  HOUR_MS,
  LINKED_CONTRACT,
  OTHER_YIELD_CADENCE,
  PLACEHOLDER_MAX_SUPPLY,
  PROOF_TOLERANCE_UNITS,
  SAME_MOMENT_MS,
  SERIES_CADENCE,
  SPOT_CADENCE,
  SUPPLY_CADENCE,
  SUPPLY_SYMBOLS,
  SUPPLY_TOKENS,
  TOP_HOLDERS_SHOWN,
  TREASURY,
  USDC_CONTRACT,
  YIELD_CADENCE,
  type CountedSymbol,
  type SupplySymbol,
} from '../../constants/stable';
import type { BookFigures, Counted, DailyHistory, Deviation, HistoryRange, RealSupplyFigures, Reserve, ReserveYield, Role, TopHolders } from '../../contracts/stable/shared';
import { STABLE_REASON, type StableBlock } from '../../contracts/stable/status';
import { absent, makeBlock, partOf, type Part } from './stable.blocks';
import { flowsWindow, windowTotal, type FlowsWindow } from './stable.flows';
import type { Hip3Dex, StableInputs } from './stable.inputs';
import type { ListedStablecoin } from './stable.list';
import { bp, shareOf, sumOf, usd } from './stable.numbers';
import { bookFigures, deviationWindow, type Candle } from './stable.peg';
import { lastValue, trimmed, windowOf, type DailyValues } from './stable.spot';
import { countedTerms, indexOf, realSupply, reserveOf, systemOf, totalOf, type CountedTerm } from './stable.supply';
import { buildReserveYield } from './stable.yield';

/* The panels more than one page shows, and the inputs as parts. Pure. */

/* Parts */

export const listPart = ({ list, now }: StableInputs): Part => partOf(list, SPOT_CADENCE, now, STABLE_REASON.LIST_NO_DATA);
export const seriesPart = ({ series, now }: StableInputs): Part => partOf(series, SERIES_CADENCE, now, STABLE_REASON.SPOT_BALANCES_NO_DATA);
export const supplyPart = ({ supply, now }: StableInputs): Part => partOf(supply, SUPPLY_CADENCE, now, STABLE_REASON.SUPPLY_NO_DATA);
export const booksPart = ({ books, now }: StableInputs): Part => partOf(books, BOOKS_CADENCE, now, STABLE_REASON.BOOKS_NO_DATA);
export const hoursPart = ({ hours, now }: StableInputs): Part => partOf(hours, HOURS_CADENCE, now, STABLE_REASON.CANDLES_NO_DATA);
export const daysPart = ({ days, now }: StableInputs): Part => partOf(days, DAYS_CADENCE, now, STABLE_REASON.CANDLES_NO_DATA);
export const ledgerPart = ({ ledger, now }: StableInputs): Part => partOf(ledger, YIELD_CADENCE, now, STABLE_REASON.LEDGER_NO_DATA);
export const otherLedgersPart = ({ otherLedgers, now }: StableInputs): Part => partOf(otherLedgers, OTHER_YIELD_CADENCE, now, STABLE_REASON.LEDGER_NO_DATA);
export const hip3Part = ({ hip3, now }: StableInputs): Part => partOf(hip3, HIP3_CADENCE, now, STABLE_REASON.HIP3_NO_DATA);
/** The declared maximums of the counted stablecoins: dated by the oldest of the two. */
export function maximumsPart({ details, now }: StableInputs): Part {
  const times = SUPPLY_SYMBOLS.map((symbol) => details?.data[symbol]?.at);
  if (times.some((at) => at === undefined)) return absent(STABLE_REASON.MAX_SUPPLY_NO_DATA);
  return partOf({ readAt: Math.min(...(times as number[])), data: null }, DETAILS_CADENCE, now, STABLE_REASON.MAX_SUPPLY_NO_DATA);
}
/** The window is behind when its end is: a copy still catching up is not fresh because it was read a moment ago. */
export function flowsPart({ flows, now }: StableInputs): { part: Part; window: FlowsWindow | null } {
  const window = flows && flowsWindow(flows.data);
  if (!window) return { part: absent(flows ? STABLE_REASON.FLOWS_READING : STABLE_REASON.FLOWS_NO_DATA), window: null };
  const part = partOf(flows, FLOWS_CADENCE, now, STABLE_REASON.FLOWS_NO_DATA);
  const behind = now - window.to > FLOWS_CADENCE.staleMs;
  return { part: behind && !part.stale ? { ...part, stale: true, reasons: [STABLE_REASON.COPY_STALE] } : part, window };
}

/* Dollars counted */

export const maxSupplies = ({ details }: StableInputs): Map<string, number> => new Map(Object.entries(details?.data ?? {}).flatMap(([symbol, { maxSupply }]) => (maxSupply === null ? [] : [[symbol, maxSupply]])));
export const termsOf = (inputs: StableInputs): CountedTerm[] | null => inputs.supply && countedTerms(inputs.supply.data, maxSupplies(inputs));
export const supplyOf = (inputs: StableInputs, symbol: CountedSymbol): number | null => termsOf(inputs)?.find((term) => term.symbol === symbol)?.usd ?? null;

export function countedBlock(inputs: StableInputs): StableBlock<Counted> {
  const terms = termsOf(inputs);
  const needs = [supplyPart(inputs), maximumsPart(inputs), listPart(inputs)];
  if (!terms && needs.every((part) => part.present)) needs.push(absent(STABLE_REASON.MAX_SUPPLY_NO_DATA));
  return makeBlock(needs, [], (flag) => {
    const total = totalOf(terms!);
    const others = total - terms![0].usd;
    const { listed } = inputs.list!.data;
    const counted = listed.filter(({ status }) => status === 'counted').length;
    return {
      totalUsd: usd(total),
      parts: terms!.map(({ symbol, basis, usd: amount }) => {
        const proved = basis === 'reserve' ? null : realSupply(inputs.supply!.data, symbol as SupplySymbol, maxSupplies(inputs).get(symbol)!)!.matches;
        if (proved === false) flag(STABLE_REASON.PROOF_DIFFERS);
        return { symbol: symbol as CountedSymbol, basis, usd: usd(amount), shareOfTotal: shareOf(amount, total), proved };
      }),
      others: { usd: usd(others), shareOfTotal: shareOf(others, total) },
      stablecoins: { counted, listed: listed.length, notCounted: listed.length - counted },
    };
  });
}

/* The reserve */

function outsideSpot({ supply, series }: StableInputs): Pick<Reserve, 'outsideSpot' | 'outsideSpotReason'> {
  const none = (outsideSpotReason: string) => ({ outsideSpot: null, outsideSpotReason });
  const spotUsd = series && lastValue(series.data.balances.USDC);
  if (!series || spotUsd === null) return none(STABLE_REASON.SPOT_BALANCES_NO_DATA);
  const { evm, trail } = supply!.data;
  const at = series.data.lastAt;
  const [reserveReadAt, reserveUsd] = [...trail, [evm.block.at, reserveOf(evm)] as [number, number]].reduce((best, reading) => (Math.abs(reading[0] - at) < Math.abs(best[0] - at) ? reading : best));
  if (Math.abs(reserveReadAt - at) > SAME_MOMENT_MS) return none(STABLE_REASON.NOT_SAME_MOMENT);
  if (spotUsd! > reserveUsd) return none(STABLE_REASON.SPOT_OVER_RESERVE);
  return { outsideSpot: { usd: usd(reserveUsd - spotUsd!), spotUsd: spotUsd!, reserveUsd: usd(reserveUsd), spotReadAt: at, reserveReadAt, basis: 'inferred' }, outsideSpotReason: null };
}

export function reserveFigures(inputs: StableInputs): Reserve {
  const { evm } = inputs.supply!.data;
  const reserve = reserveOf(evm);
  const outside = evm.usdcSupply - reserve;
  return {
    usd: usd(reserve),
    treasury: { address: TREASURY, usd: usd(evm.treasury), shareOfReserve: shareOf(evm.treasury, reserve) },
    linkedContract: { address: LINKED_CONTRACT, usd: usd(evm.linkedContract), shareOfReserve: shareOf(evm.linkedContract, reserve) },
    ratio: evm.linkedContract > 0 ? bp(evm.treasury / evm.linkedContract) : null,
    erc20: {
      contract: USDC_CONTRACT,
      supplyUsd: usd(evm.usdcSupply),
      reserveShareOfErc20: shareOf(reserve, evm.usdcSupply),
      outsideReserveUsd: usd(outside),
      outsideReserveShareOfErc20: shareOf(outside, evm.usdcSupply),
    },
    block: evm.block,
    ...outsideSpot(inputs),
  };
}
export const reserveBlock = (inputs: StableInputs): StableBlock<Reserve> => makeBlock([supplyPart(inputs)], [], () => reserveFigures(inputs));

/* Real supply */

export const declaredMaximum = (max: number | undefined): { declaredMaximum: number | null; declaredMaximumReason: string | null } => {
  if (max === undefined) return { declaredMaximum: null, declaredMaximumReason: STABLE_REASON.MAX_SUPPLY_NO_DATA };
  if (max >= PLACEHOLDER_MAX_SUPPLY) return { declaredMaximum: null, declaredMaximumReason: STABLE_REASON.PLACEHOLDER_MAXIMUM };
  return { declaredMaximum: usd(max), declaredMaximumReason: null };
};
/** Under half a cent the two readings are one. */
const SAME_UNITS = 0.005;
export function realSupplyFigures(inputs: StableInputs, symbol: SupplySymbol, flag: (reason: string) => void): RealSupplyFigures {
  const max = maxSupplies(inputs).get(symbol)!;
  const real = realSupply(inputs.supply!.data, symbol, max)!;
  const { supply } = inputs.supply!.data.evm.tokens[symbol];
  const { contract, parked } = SUPPLY_TOKENS[symbol];
  const free = supply - real.onHyperEvm;
  if (!real.matches) flag(STABLE_REASON.PROOF_DIFFERS);
  return {
    symbol,
    units: usd(real.units),
    ...declaredMaximum(max),
    takenOff: [{ address: systemOf(symbol), role: 'systemAddress' }, ...parked.map((address) => ({ address, role: 'genesisHolder' as const }))],
    proof: {
      onHyperEvmUnits: usd(real.onHyperEvm),
      differenceUnits: usd(real.differenceUnits),
      toleranceUnits: PROOF_TOLERANCE_UNITS,
      result: real.differenceUnits < SAME_UNITS ? 'matches' : real.matches ? 'matchesWithin' : 'differs',
      withinUnits: real.differenceUnits < SAME_UNITS ? 0 : Math.ceil(real.differenceUnits),
    },
    erc20: { contract, supplyUnits: usd(supply), freeUnits: usd(free), freeShareOfErc20: shareOf(free, supply), systemShareOfErc20: shareOf(real.onHyperEvm, supply) },
  };
}
/** The inputs of a real supply; missing too when the supply works out negative. */
export function realSupplyNeeds(inputs: StableInputs): Part[] {
  const needs = [supplyPart(inputs), maximumsPart(inputs)];
  return needs.every((part) => part.present) && !termsOf(inputs) ? [...needs, absent(STABLE_REASON.MAX_SUPPLY_NO_DATA)] : needs;
}

/* Daily series */

export function dailyHistory(inputs: StableInputs, whole: DailyValues): DailyHistory | null {
  const { from: start, lastAt, previousAt } = inputs.series!.data;
  if (whole.every((value) => value === null)) return null;
  const { from, values } = trimmed(whole, start);
  const last = lastValue(values);
  const before = values[values.length - 2] ?? null;
  return {
    from,
    values,
    lastAt,
    sincePreviousDay: last !== null && before !== null && previousAt !== null ? { change: last - before, changeShare: shareOf(last - before, before), at: previousAt } : null,
    windows: { d30: windowOf(values, from, 30), d90: windowOf(values, from, 90), y1: windowOf(values, from, 365), all: windowOf(values, from, null) },
  };
}

/* Markets */

export const listedOf = ({ list }: StableInputs, symbol: string): ListedStablecoin | undefined => list?.data.listed.find((row) => row.symbol === symbol);
export const figuresOf = ({ books }: StableInputs, symbol: string): BookFigures | null => {
  const book = books?.data[symbol];
  return book ? bookFigures(book) : null;
};

/** The hours and the days of one stablecoin against $1. The windows end with the last bucket that is over. */
export function deviationOf(inputs: StableInputs, symbol: SupplySymbol, range: HistoryRange): Deviation {
  const { end, rows } = inputs.hours!.data;
  const byHour = (days: number) => deviationWindow(rows[symbol], HOUR_MS, end - days * DAY_MS, end);
  const days = inputs.days?.data;
  const daily = range === 'all';
  const candles: Candle[] = daily ? (days?.rows[symbol] ?? []) : rows[symbol].filter(([at]) => at >= end - Number.parseInt(range, 10) * DAY_MS);
  return {
    symbol,
    countedFrom: { trades: COUNTED_TRADES, usd: COUNTED_USD },
    windows: { '7d': byHour(7), '14d': byHour(14), '30d': byHour(30), '90d': byHour(90), all: days ? deviationWindow(days.rows[symbol], DAY_MS, 0, days.end) : null },
    series: { range, step: daily ? 'day' : 'hour', points: candles.filter(([, , , trades]) => trades > 0).map(([at, close, dollars, trades]) => [at, bp((close - 1) * 10_000), dollars, trades]) },
  };
}

/* Flows */

export const NOT_READ = { withdrawals: STABLE_REASON.WITHDRAWALS_NOT_FOLLOWED, netFlow: STABLE_REASON.WITHDRAWALS_NOT_FOLLOWED, mintsAndBurns: STABLE_REASON.MINTS_RECENT_BLOCKS_ONLY };
export function creditedFigures(window: FlowsWindow) {
  const { usd: amount, credits } = windowTotal(window);
  return { window: { from: window.from, to: window.to, hours: window.hours.length }, usd: usd(amount), credits };
}

/* The reserve yield */

export const yieldBlock = (inputs: StableInputs): StableBlock<ReserveYield> => makeBlock([ledgerPart(inputs)], [], () => buildReserveYield(inputs.ledger!.data.updates, inputs.now));

/* Roles */

export const dexsOf = ({ hip3 }: StableInputs, symbol: CountedSymbol): Hip3Dex[] => (hip3?.data ?? []).filter(({ collateral }) => collateral === indexOf(symbol));
export function roleOf(inputs: StableInputs, symbol: CountedSymbol): Role {
  const { roles, spotVolumeUsd } = inputs.list!.data;
  const role = roles[symbol];
  const dexs = dexsOf(inputs, symbol);
  const payments = symbol === 'USDC' ? inputs.ledger && buildReserveYield(inputs.ledger.data.updates, inputs.now).payments.length : inputs.otherLedgers && inputs.otherLedgers.data[symbol].payments;
  return {
    symbol,
    pairs: role.pairs,
    activePairs: role.activePairs,
    volumeUsd: usd(role.volumeUsd),
    shareOfSpotVolume: shareOf(role.volumeUsd, spotVolumeUsd),
    hip3: inputs.hip3 && {
      dexs: dexs.length,
      markets: sumOf(dexs, (dex) => dex.listed),
      liveMarkets: sumOf(dexs, (dex) => dex.live),
      volumeUsd: usd(sumOf(dexs, (dex) => dex.volumeUsd)),
      openInterestUsd: usd(sumOf(dexs, (dex) => dex.openInterestUsd)),
    },
    reserveYieldPayments: payments,
  };
}
export const rolesBlock = (inputs: StableInputs): StableBlock<{ rows: Role[] }> =>
  makeBlock([listPart(inputs)], [hip3Part(inputs), ledgerPart(inputs), otherLedgersPart(inputs)], () => ({ rows: COUNTED_SYMBOLS.map((symbol) => roleOf(inputs, symbol)) }));

/* Top holders */

export const setAsideOf = (symbol: SupplySymbol): string[] => [systemOf(symbol), ...SUPPLY_TOKENS[symbol].parked];
export const holdersPart = ({ holders, now }: StableInputs, symbol: SupplySymbol): Part => partOf(holders?.[symbol] ?? null, HOLDERS_CADENCE, now, STABLE_REASON.HOLDERS_NO_DATA);
export function topHoldersOf(inputs: StableInputs, symbol: SupplySymbol): TopHolders {
  const { holders, total, rows } = inputs.holders![symbol]!.data;
  const setAside = setAsideOf(symbol);
  const shown = rows.filter(({ address }) => !setAside.includes(address)).slice(0, TOP_HOLDERS_SHOWN);
  const held = sumOf(shown, (row) => row.units);
  const placeholders = sumOf(rows.filter(({ address }) => setAside.includes(address)), (row) => row.units);
  return {
    symbol,
    setAside,
    rows: shown.map(({ address, units }) => ({ address, units: usd(units), shareOfRowsShown: shareOf(units, held) })),
    rowsUnits: usd(held),
    rowsShareOfSpotBalances: shareOf(held, total - placeholders),
    holders,
  };
}
