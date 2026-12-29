import { COUNTED_SYMBOLS, LARGE_CREDITS_MAX, LARGE_CREDIT_USD, LINKED_CONTRACT, MINTS_CADENCE, RESERVE_DAYS_CADENCE, SUPPLY_SYMBOLS, SUPPLY_TOKENS, USDC_CONTRACT, VERY_LARGE_CREDIT_USD, type CountedSymbol, type SupplySymbol } from '../../constants/stable';
import type { CreditRow, StableFlows } from '../../contracts/stable/flows';
import type { StableOverview } from '../../contracts/stable/overview';
import type { StablePeg } from '../../contracts/stable/peg';
import type { StableReserveYield } from '../../contracts/stable/reserve-yield';
import type { HistoryRange } from '../../contracts/stable/shared';
import { STABLE_REASON } from '../../contracts/stable/status';
import type { Stablecoin } from '../../contracts/stable/stablecoin';
import type { ListedRow, StableSupply } from '../../contracts/stable/supply';
import { RY_ASSISTANCE_FUND, RY_INTEREST_ADDRESS } from '../revenue/reserve-yield.ledger';
import { absent, makeBlock, pageOf, partOf } from './stable.blocks';
import { windowOut, type FlowsWindow } from './stable.flows';
import type { StableInputs } from './stable.inputs';
import { daysBetween, shareOf, sumOf, usd } from './stable.numbers';
import {
  booksPart, countedBlock, creditedFigures, dailyHistory, daysPart, declaredMaximum, deviationOf, dexsOf, figuresOf, flowsPart, hip3Part, holdersPart, hoursPart, ledgerPart, listedOf,
  listPart, maxSupplies, maximumsPart, NOT_READ, otherLedgersPart, realSupplyFigures, realSupplyNeeds, reserveBlock, reserveFigures, rolesBlock, roleOf, seriesPart, supplyOf, supplyPart, topHoldersOf, yieldBlock,
} from './stable.panels';
import { addSeries, lastValue, type DailyValues } from './stable.spot';
import { systemOf } from './stable.supply';
import { buildReserveDays, buildReserveYield, ledgerRows } from './stable.yield';

/* The six answers, each from its inputs. Pure. */

const withPage = <T extends Parameters<typeof pageOf>[0]>(blocks: T) => ({ page: pageOf(blocks), ...blocks });
const isSupplySymbol = (symbol: string): symbol is SupplySymbol => (SUPPLY_SYMBOLS as readonly string[]).includes(symbol);
/** `interest account` of a stablecoin: 0x50 and its token index, as the system address is 0x20 and the index. */
const interestAccountOf = (symbol: string): string => systemOf(symbol).replace('0x2', '0x5');

/** Price of a counted stablecoin: the mid of its book, the same on every page. */
function priceOf(inputs: StableInputs, symbol: string): { price: number | null; gapBp: number | null; priceReason: string | null } {
  if (symbol === 'USDC') return { price: null, gapBp: null, priceReason: STABLE_REASON.UNIT_OF_QUOTE };
  if (!isSupplySymbol(symbol)) return { price: null, gapBp: null, priceReason: listedOf(inputs, symbol)?.pair ? STABLE_REASON.NOT_A_DOLLAR_PRICE : STABLE_REASON.NO_USDC_PAIR };
  const figures = figuresOf(inputs, symbol);
  if (!figures) return { price: null, gapBp: null, priceReason: STABLE_REASON.BOOKS_NO_DATA };
  return { price: figures.mid, gapBp: figures.gapBp, priceReason: figures.midReason };
}

export function buildOverview(inputs: StableInputs): StableOverview {
  const { part: flows, window } = flowsPart(inputs);
  const { series } = inputs;
  const others = series && addSeries(series.data.balances.USDT0, series.data.balances.USDE);
  const empty = series && [series.data.balances.USDC, others!].some((values) => values.every((value) => value === null));
  return withPage({
    counted: countedBlock(inputs),
    history: makeBlock([empty ? absent(STABLE_REASON.SPOT_BALANCES_NO_DATA) : seriesPart(inputs)], [], () => ({ usdc: dailyHistory(inputs, series!.data.balances.USDC)!, others: dailyHistory(inputs, others!)! })),
    reserve: reserveBlock(inputs),
    table: makeBlock([listPart(inputs)], [supplyPart(inputs), maximumsPart(inputs), booksPart(inputs), seriesPart(inputs)], () => ({
      rows: COUNTED_SYMBOLS.map((symbol) => {
        const supply = supplyOf(inputs, symbol);
        return {
          symbol,
          basis: symbol === 'USDC' ? ('reserve' as const) : ('realSupply' as const),
          contract: isSupplySymbol(symbol) ? SUPPLY_TOKENS[symbol].contract : USDC_CONTRACT,
          supplyUsd: supply === null ? null : usd(supply),
          ...priceOf(inputs, symbol),
          volume24hUsd: volumeOf(inputs, symbol),
          holders: series ? lastValue(series.data.holders[symbol]) : null,
          onSpotUnits: series ? lastValue(series.data.balances[symbol]) : null,
        };
      }),
    })),
    books: makeBlock([booksPart(inputs)], [], (flag) => ({
      rows: SUPPLY_SYMBOLS.flatMap((symbol) => {
        const figures = figuresOf(inputs, symbol);
        if (!figures) flag(STABLE_REASON.BOOKS_NO_DATA);
        return figures ? [{ symbol, ...figures }] : [];
      }),
    })),
    credited: makeBlock([flows], [], () => ({ ...creditedFigures(window!), notRead: NOT_READ })),
    reserveYield: yieldBlock(inputs),
    roles: rolesBlock(inputs),
  });
}
const volumeOf = (inputs: StableInputs, symbol: string): number | null => {
  const pair = listedOf(inputs, symbol)?.pair;
  return pair ? usd(pair.volumeUsd) : null;
};

export function buildSupply(inputs: StableInputs): StableSupply {
  const { series, mints } = inputs;
  const perSymbol = (of: (symbol: CountedSymbol) => DailyValues) => ({ USDC: dailyHistory(inputs, of('USDC')), USDT0: dailyHistory(inputs, of('USDT0')), USDE: dailyHistory(inputs, of('USDE')) });
  return withPage({
    counted: countedBlock(inputs),
    realSupply: makeBlock(realSupplyNeeds(inputs), [], (flag) => ({ usdcReason: STABLE_REASON.CORE_SUPPLY_NOT_READABLE, rows: SUPPLY_SYMBOLS.map((symbol) => realSupplyFigures(inputs, symbol, flag)) })),
    history: makeBlock([seriesPart(inputs)], [], () => perSymbol((symbol) => series!.data.balances[symbol])),
    reserve: makeBlock([supplyPart(inputs)], [], () => ({ ...reserveFigures(inputs), hip2Usd: series?.data.hip2Usdc == null ? null : usd(series.data.hip2Usdc) })),
    mints: makeBlock([partOf(mints, MINTS_CADENCE, inputs.now, STABLE_REASON.MINTS_NO_DATA)], [], () => mints!.data),
    listed: makeBlock([listPart(inputs)], [supplyPart(inputs), maximumsPart(inputs), booksPart(inputs)], (flag) => {
      const maximums = maxSupplies(inputs);
      const rows = inputs.list!.data.listed
        .filter(({ symbol }) => symbol !== 'USDC')
        .map(({ symbol, fullName, tokenId, status, contract }): ListedRow => {
          const real = isSupplySymbol(symbol) ? supplyOf(inputs, symbol) : null;
          const why = status === 'counted' ? STABLE_REASON.SUPPLY_NO_DATA : status === 'linkedNotChecked' ? STABLE_REASON.LINKED_NOT_CHECKED : STABLE_REASON.NOT_LINKED;
          const { price, priceReason } = priceOf(inputs, symbol);
          if (status !== 'notLinked' && !maximums.has(symbol)) flag(STABLE_REASON.MAX_SUPPLY_NO_DATA);
          return {
            symbol, name: fullName, tokenId, status, contract,
            realSupplyUnits: real === null ? null : usd(real),
            realSupplyReason: real === null ? why : null,
            ...(status === 'notLinked' ? { declaredMaximum: null, declaredMaximumReason: STABLE_REASON.NOT_LINKED } : declaredMaximum(maximums.get(symbol))),
            price, priceReason,
            volume24hUsd: volumeOf(inputs, symbol),
          };
        });
      return { rows, notLinked: rows.filter(({ status }) => status === 'notLinked').length };
    }),
    holders: makeBlock([seriesPart(inputs)], [], () => perSymbol((symbol) => series!.data.holders[symbol])),
    topHolders: topHoldersBlock(inputs),
  });
}
function topHoldersBlock(inputs: StableInputs): StableSupply['topHolders'] {
  const read = SUPPLY_SYMBOLS.filter((symbol) => inputs.holders?.[symbol]);
  // One list is enough to show the panel; the one that is missing is an incomplete reading.
  const parts = SUPPLY_SYMBOLS.map((symbol) => holdersPart(inputs, symbol));
  return makeBlock(read.length ? [] : parts, read.length ? parts : [], () => ({ rows: read.map((symbol) => topHoldersOf(inputs, symbol)), notRead: [{ symbol: 'USDC', reason: STABLE_REASON.HOLDERS_LIST_NOT_READ }] }));
}

export function buildPeg(inputs: StableInputs, range: HistoryRange): StablePeg {
  const { books, list, hours } = inputs;
  const figures = SUPPLY_SYMBOLS.map((symbol) => figuresOf(inputs, symbol));
  const windows = hours && SUPPLY_SYMBOLS.map((symbol) => deviationOf(inputs, symbol, '14d').windows['14d']);
  const bookNeeds = figures.some((row) => row === null) ? [absent(STABLE_REASON.BOOKS_NO_DATA)] : [booksPart(inputs)];
  return withPage({
    glance: makeBlock(bookNeeds, [hoursPart(inputs), listPart(inputs)], () => ({
      pairs: figures.length,
      midsWithin20bp: figures.filter((row) => row!.gapBp !== null && Math.abs(row!.gapBp) <= 20).length,
      deepBooks: figures.filter((row) => row!.within20bp.bid.requirement === 'met' && row!.within20bp.ask.requirement === 'met').length,
      hours14d: windows && { beyond20bp: sumOf(windows, (window) => window?.beyond20bp ?? 0), counted: sumOf(windows, (window) => window?.counted ?? 0) },
      volume24hUsd: list ? usd(sumOf(SUPPLY_SYMBOLS, (symbol) => listedOf(inputs, symbol)?.pair?.volumeUsd ?? 0)) : null,
    })),
    books: makeBlock(bookNeeds, [listPart(inputs)], () => ({
      rows: Object.entries(books!.data).map(([symbol, book]) => {
        const dollars = (levels: [number, number][]): [number, number][] => levels.map(([price, size]) => [price, usd(price * size)]);
        return { symbol, thin: !isSupplySymbol(symbol), ...figuresOf(inputs, symbol)!, volume24hUsd: volumeOf(inputs, symbol), bids: dollars(book.bids), asks: dollars(book.asks) };
      }),
    })),
    deviation: makeBlock([hoursPart(inputs)], [daysPart(inputs)], () => ({ rows: SUPPLY_SYMBOLS.map((symbol) => deviationOf(inputs, symbol, range)) })),
    trading: makeBlock([hoursPart(inputs)], [listPart(inputs), supplyPart(inputs), maximumsPart(inputs)], () => ({
      rows: SUPPLY_SYMBOLS.map((symbol, i) => {
        const volume24hUsd = volumeOf(inputs, symbol);
        const supply = supplyOf(inputs, symbol);
        const window = windows![i];
        return {
          symbol,
          volume24hUsd,
          volumeShareOfRealSupply: volume24hUsd === null || supply === null ? null : shareOf(volume24hUsd, supply),
          hoursTraded14d: window?.traded ?? 0,
          volume14dUsd: window?.volumeUsd ?? 0,
          trades14d: window?.trades ?? 0,
          medianTradesAnHour: window?.medianTrades ?? null,
        };
      }),
    })),
  });
}

export function buildFlows(inputs: StableInputs): StableFlows {
  const { part, window } = flowsPart(inputs);
  const credit = (total: number, [at, amount, address]: [number, number, string]): CreditRow => ({ at, usd: amount, address, linkedContract: address === LINKED_CONTRACT, shareOfWindow: shareOf(amount, total) });
  const large = (read: FlowsWindow) => read.hours.flatMap(({ fold }) => fold.large).sort((a, b) => b[1] - a[1]);
  return withPage({
    glance: makeBlock([part], [], () => {
      const figures = creditedFigures(window!);
      const { hours } = window!;
      const busiest = hours.reduce((best, hour) => (hour.fold.usd > best.fold.usd ? hour : best));
      const linked = sumOf(hours, ({ fold }) => fold.linked.usd);
      const out = windowOut(window!);
      const [largest] = large(window!);
      return {
        ...figures,
        receivingAccounts: new Set(hours.flatMap(({ fold }) => fold.accounts)).size,
        busiestHour: busiest.fold.usd > 0 ? { at: busiest.at, usd: usd(busiest.fold.usd), credits: busiest.fold.credits } : null,
        largest: largest ? credit(figures.usd, largest) : null,
        toLinkedContract: { address: LINKED_CONTRACT, usd: usd(linked), credits: sumOf(hours, ({ fold }) => fold.linked.credits), shareOfWindow: shareOf(linked, figures.usd) },
        out: { usd: usd(out.usd), sends: out.sends },
        netUsd: usd(figures.usd - out.usd),
        notRead: NOT_READ,
        windows: [
          { id: '24h' as const, live: true, reason: null },
          { id: '7d' as const, live: false, reason: STABLE_REASON.WINDOW_NOT_STORED },
        ],
      };
    }),
    hours: makeBlock([part], [], () => ({ rows: window!.hours.map(({ at, fold }) => ({ at, usd: usd(fold.usd), credits: fold.credits, linkedUsd: usd(fold.linked.usd), outUsd: usd(fold.out.usd), sends: fold.out.sends, netUsd: usd(fold.usd - fold.out.usd) })) })),
    largest: makeBlock([part], [], () => {
      const all = large(window!);
      const millions = all.filter(([, amount]) => amount >= VERY_LARGE_CREDIT_USD);
      const total = creditedFigures(window!).usd;
      return {
        fromUsd: LARGE_CREDIT_USD,
        total: all.length,
        usd: usd(sumOf(all, ([, amount]) => amount)),
        from1m: { count: millions.length, usd: usd(sumOf(millions, ([, amount]) => amount)) },
        rows: all.slice(0, LARGE_CREDITS_MAX).map((row) => credit(total, row)),
      };
    }),
  });
}

export function buildReserveYieldPage(inputs: StableInputs): StableReserveYield {
  const { ledger, otherLedgers, reserveDays } = inputs;
  return withPage({
    yield: makeBlock([ledgerPart(inputs)], [], () => {
      const built = buildReserveYield(ledger!.data.updates, inputs.now);
      return {
        ...built,
        interestAccount: RY_INTEREST_ADDRESS,
        assistanceFund: RY_ASSISTANCE_FUND,
        daysBetweenPayments: built.payments.slice(1).map(({ day }, i) => daysBetween(built.payments[i].day, day)),
        balances: ledger!.data.balances,
      };
    }),
    reserve: reserveBlock(inputs),
    ledger: makeBlock([ledgerPart(inputs)], [], () => ledgerRows(ledger!.data.updates)),
    rate: makeBlock([partOf(reserveDays, RESERVE_DAYS_CADENCE, inputs.now, STABLE_REASON.RESERVE_DAYS_NO_DATA), ledgerPart(inputs)], [], (flag) => {
      if (reserveDays!.data.length === 0) flag(STABLE_REASON.RESERVE_DAYS_NONE_YET);
      return buildReserveDays(reserveDays!.data, buildReserveYield(ledger!.data.updates, inputs.now).payments);
    }),
    others: makeBlock([otherLedgersPart(inputs)], [], () => ({ rows: SUPPLY_SYMBOLS.map((symbol) => ({ symbol, interestAccount: interestAccountOf(symbol), ...otherLedgers!.data[symbol] })) })),
  });
}

export function buildStablecoin(inputs: StableInputs, symbol: CountedSymbol, tokenId: string, range: HistoryRange): Stablecoin {
  const { series } = inputs;
  const other = isSupplySymbol(symbol) ? symbol : null;
  const historyBlock = (of: 'balances' | 'holders') => {
    const history = series && dailyHistory(inputs, series.data[of][symbol]);
    return makeBlock([history ? seriesPart(inputs) : absent(STABLE_REASON.SPOT_BALANCES_NO_DATA)], [], () => history!);
  };
  const blocks = {
    reserve: other ? null : reserveBlock(inputs),
    realSupply: other && makeBlock(realSupplyNeeds(inputs), [], (flag) => realSupplyFigures(inputs, other, flag)),
    market: other && makeBlock([figuresOf(inputs, other) ? booksPart(inputs) : absent(STABLE_REASON.BOOKS_NO_DATA)], [listPart(inputs)], () => ({ ...figuresOf(inputs, other)!, volume24hUsd: volumeOf(inputs, other) })),
    deviation: other && makeBlock([hoursPart(inputs)], [daysPart(inputs)], () => deviationOf(inputs, other, range)),
    spotBalances: historyBlock('balances'),
    holders: historyBlock('holders'),
    topHolders: other && makeBlock([holdersPart(inputs, other)], [], () => topHoldersOf(inputs, other)),
    role: makeBlock([listPart(inputs)], [hip3Part(inputs), other ? otherLedgersPart(inputs) : ledgerPart(inputs)], () => ({
      ...roleOf(inputs, symbol),
      dexs:
        inputs.hip3 &&
        dexsOf(inputs, symbol)
          .sort((a, b) => b.openInterestUsd - a.openInterestUsd || b.volumeUsd - a.volumeUsd)
          .map(({ dex, name, listed, live, halted, volumeUsd, openInterestUsd }) => ({ dex, name, markets: listed, liveMarkets: live, haltedMarkets: halted, volumeUsd: usd(volumeUsd), openInterestUsd: usd(openInterestUsd) })),
    })),
    reserveYield: other ? null : yieldBlock(inputs),
  };
  return {
    page: pageOf(blocks),
    identity: {
      symbol,
      tokenId,
      basis: other ? 'realSupply' : 'reserve',
      contract: other ? SUPPLY_TOKENS[other].contract : USDC_CONTRACT,
      systemAddress: systemOf(symbol),
      symbols: [...COUNTED_SYMBOLS],
      alignedReason: STABLE_REASON.ALIGNED_NOT_READABLE,
    },
    ...blocks,
    topHoldersReason: other ? null : STABLE_REASON.HOLDERS_LIST_NOT_READ,
  };
}
