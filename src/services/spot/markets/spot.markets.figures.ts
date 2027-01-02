import {
  SPOT_BOOK_MAX_AGE_MS,
  SPOT_BREADTH_MIN_VOLUME_USD,
  SPOT_BREADTH_TOP_PAIRS,
  SPOT_LARGE_PAIR_USD,
  SPOT_MARKETS_SERIES_PAIRS,
  SPOT_TIGHT_SPREAD_BP,
  SPOT_VOLUME_BRACKETS_USD,
} from '../../../constants/spot';
import type { SpotBook, SpotBooksCopy, SpotRegistry } from '../../../contracts/spot/copies';
import type {
  SpotBookFigures,
  SpotBookRow,
  SpotMarketsBooks,
  SpotMarketsBrackets,
  SpotMarketsBreadth,
  SpotMarketsDays,
  SpotMarketsGlance,
  SpotPairRow,
} from '../../../contracts/spot/markets';
import { spotBookFigures, spotBookPairs } from '../section/spot.book';
import { sumDay, type SpotDayMarket, type SpotDayVolumes } from '../section/spot.days';
import { isTraded, pairsByVolume, shareOf, spotPairRef, type SpotModel, type SpotPair } from '../section/spot.model';
import { bridgedOf } from '../section/spot.registry';

/*
 * The figures of the Spot Markets tab made from the market model, the token registry, the daily volumes and the order
 * books. Pure: no I/O, no clock but the one given.
 */

const sum = <T>(list: T[], of: (item: T) => number): number => list.reduce((total, item) => total + of(item), 0);

export function marketsGlance(model: SpotModel): SpotMarketsGlance {
  const largest = pairsByVolume(model).find((pair) => (pair.volumeUsd ?? 0) > 0);
  const large = model.pairs.filter((pair) => (pair.volumeUsd ?? 0) >= SPOT_LARGE_PAIR_USD);
  const withPrice = model.pairs.filter((pair) => pair.midPx !== null).length;
  return {
    pairs: {
      total: model.pairs.length,
      traded: model.pairs.filter(isTraded).length,
      idle: model.pairs.filter((pair) => pair.volumeQuote === 0).length,
      withPrice,
      withoutPrice: model.pairs.length - withPrice,
    },
    volume24h: model.volumeUsd,
    largestPair: largest ? { ...spotPairRef(largest), volume24h: largest.volumeUsd as number } : null,
    large: { minVolumeUsd: SPOT_LARGE_PAIR_USD, pairs: large.length, volume24h: sum(large, (pair) => pair.volumeUsd ?? 0) },
  };
}

/** The volume by day: the pairs with the most volume over the days given one by one, every other pair read summed. */
export function marketsDays(model: SpotModel, market: SpotDayMarket): SpotMarketsDays {
  const total = ({ usd }: SpotDayVolumes): number => sum([...usd.values()], (value) => value);
  const series = market.read
    .map((entry) => ({ entry, total: total(entry) }))
    .filter((ranked) => ranked.total > 0)
    .sort((a, b) => b.total - a.total || a.entry.pair.coin.localeCompare(b.entry.pair.coin))
    .slice(0, SPOT_MARKETS_SERIES_PAIRS)
    .map(({ entry }) => entry);
  const rest = market.read.filter((entry) => !series.includes(entry));
  return {
    series: series.map(({ pair }) => spotPairRef(pair)),
    points: market.days.map((at) => ({ at, series: series.map(({ usd }) => usd.get(at) ?? 0), rest: sumDay(rest, at) })),
    restPairs: rest.length,
    pairsRead: market.read.length,
    pairsTotal: model.pairs.length,
  };
}

/** By day: the pairs at or over the floor, and the share of the largest ones. The pairs read are the same every day. */
export function marketsBreadth(model: SpotModel, market: SpotDayMarket): SpotMarketsBreadth {
  return {
    minVolumeUsd: SPOT_BREADTH_MIN_VOLUME_USD,
    topPairs: SPOT_BREADTH_TOP_PAIRS,
    points: market.days.map((at) => {
      const volumes = market.read.map(({ usd }) => usd.get(at) ?? 0).sort((a, b) => b - a);
      const total = sum(volumes, (value) => value);
      // Spot never has a day without a trade: no volume at all is a day the candles do not give, never a count of 0.
      if (total <= 0) return { at, pairsAbove: null, topShare: null };
      return {
        at,
        pairsAbove: volumes.filter((value) => value >= SPOT_BREADTH_MIN_VOLUME_USD).length,
        topShare: shareOf(sum(volumes.slice(0, SPOT_BREADTH_TOP_PAIRS), (value) => value), total),
      };
    }),
    pairsRead: market.read.length,
    pairsTotal: model.pairs.length,
  };
}

/** How many of the largest pairs make at least half of the volume; null without volume. */
function halfPairs(model: SpotModel): number | null {
  if (model.volumeUsd <= 0) return null;
  let cumulative = 0;
  let pairs = 0;
  for (const pair of pairsByVolume(model)) {
    cumulative += pair.volumeUsd ?? 0;
    pairs += 1;
    if (cumulative >= model.volumeUsd / 2) break;
  }
  return pairs;
}

export function marketsBrackets(model: SpotModel): SpotMarketsBrackets {
  const counted = model.pairs.filter((pair) => isTraded(pair) && pair.volumeUsd !== null);
  return {
    rows: SPOT_VOLUME_BRACKETS_USD.map((minUsd, index) => {
      const maxUsd = index === 0 ? null : SPOT_VOLUME_BRACKETS_USD[index - 1];
      const inside = counted.filter((pair) => (pair.volumeUsd as number) >= minUsd && (maxUsd === null || (pair.volumeUsd as number) < maxUsd));
      const volume24h = sum(inside, (pair) => pair.volumeUsd as number);
      return { minUsd, maxUsd, pairs: inside.length, volume24h, share: shareOf(volume24h, model.volumeUsd) };
    }),
    halfPairs: halfPairs(model),
    pricedNoTrade: model.pairs.filter((pair) => pair.volumeQuote === 0 && pair.midPx !== null).length,
    unpricedPairs: model.pairs.filter((pair) => isTraded(pair) && pair.volumeUsd === null).length,
  };
}

const NO_FIGURES: SpotBookFigures = {
  spreadBp: null,
  depthUsd: null,
  depthAtLeast: false,
  depthReason: null,
  buyBp: null,
  sellBp: null,
  costBp: null,
  costReason: null,
};

/** A book young enough to say something of the market. */
const current = (book: SpotBook | undefined, now: number): SpotBook | null => (book && now - book.readAt <= SPOT_BOOK_MAX_AGE_MS ? book : null);

/** One pair against the books copy: what its book gives, or why nothing is. Also the page of one token. */
export function bookRow(pair: SpotPair, registry: SpotRegistry | null, copy: SpotBooksCopy, now: number): SpotBookRow {
  const book = current(copy.books[pair.coin], now);
  const figures = book && spotBookFigures(book);
  return {
    ...spotPairRef(pair),
    bridged: bridgedOf(registry, pair.base),
    // Only pairs with volume in dollars have their books read.
    volume24h: pair.volumeUsd as number,
    readAt: book?.readAt ?? null,
    source: book?.source ?? null,
    reason: figures ? null : book ? 'no_two_sides' : copy.failed[pair.coin] !== undefined ? 'read_failed' : 'not_read',
    ...(figures ?? NO_FIGURES),
  };
}

type Spread = SpotBookRow & { spreadBp: number };

export function marketsBooks(model: SpotModel, registry: SpotRegistry | null, copy: SpotBooksCopy, now: number, rules: SpotMarketsBooks['rules']): SpotMarketsBooks {
  const rows = spotBookPairs(model).map((pair) => bookRow(pair, registry, copy, now));
  const read = rows.filter((row): row is Spread => row.spreadBp !== null);
  const tight = read.filter((row) => row.spreadBp < SPOT_TIGHT_SPREAD_BP);
  const volume = (list: SpotBookRow[]): number => sum(list, (row) => row.volume24h);
  // Stable: of two equal spreads the more traded pair is named.
  const bySpread = [...read].sort((a, b) => a.spreadBp - b.spreadBp);
  const widest = [...read].sort((a, b) => b.spreadBp - a.spreadBp)[0];
  const named = (row: Spread | undefined) => (row ? { coin: row.coin, name: row.name, base: row.base, quote: row.quote, spreadBp: row.spreadBp } : null);
  const times = rows.flatMap((row) => (row.readAt === null ? [] : [row.readAt]));
  return {
    rules,
    rows,
    summary: {
      pairsRead: read.length,
      volume24h: volume(read),
      shareOfSpot: shareOf(volume(rows), model.volumeUsd),
      tight: { pairs: tight.length, volume24h: volume(tight), share: shareOf(volume(tight), volume(read)) },
      cannotAbsorb: read.filter((row) => row.costReason !== null).length,
      tightest: named(bySpread[0]),
      widest: named(widest),
      readFrom: times.length ? Math.min(...times) : null,
      readTo: times.length ? Math.max(...times) : null,
    },
  };
}

export function priceOf(pair: SpotPair): Pick<SpotPairRow, 'price' | 'priceReason'> {
  if (pair.midPx !== null) return { price: pair.midPx, priceReason: null };
  return { price: null, priceReason: pair.volumeQuote === null ? 'no_context' : 'no_mid' };
}

export function changeOf(pair: SpotPair): Pick<SpotPairRow, 'change24h' | 'changeReason'> {
  if (pair.volumeQuote === null) return { change24h: null, changeReason: 'no_context' };
  if (!isTraded(pair)) return { change24h: null, changeReason: 'no_trade' };
  if (pair.markPx === null || pair.prevDayPx === null) return { change24h: null, changeReason: 'no_previous_price' };
  return { change24h: pair.markPx / pair.prevDayPx - 1, changeReason: null };
}

/** The volume in dollars. No trade is 0 in any currency, priced quote or not. */
export function volumeOf(pair: SpotPair): Pick<SpotPairRow, 'volume24h' | 'volumeReason'> {
  if (pair.volumeQuote === null) return { volume24h: null, volumeReason: 'no_context' };
  if (pair.volumeQuote === 0) return { volume24h: 0, volumeReason: null };
  return { volume24h: pair.volumeUsd, volumeReason: pair.volumeUsd === null ? 'unpriced_quote' : null };
}

export function marketsPairs(model: SpotModel, registry: SpotRegistry | null): SpotPairRow[] {
  return pairsByVolume(model).map((pair) => {
    const volume = volumeOf(pair);
    return {
      ...spotPairRef(pair),
      fullName: pair.base.fullName,
      bridged: bridgedOf(registry, pair.base),
      traded: pair.volumeQuote === null ? null : isTraded(pair),
      ...priceOf(pair),
      ...changeOf(pair),
      ...volume,
      share: volume.volume24h === null ? null : shareOf(volume.volume24h, model.volumeUsd),
    };
  });
}
