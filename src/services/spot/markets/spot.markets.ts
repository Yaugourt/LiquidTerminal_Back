import {
  SPOT_BOOK_BAND_BP,
  SPOT_BOOK_LEVELS,
  SPOT_BOOK_ORDER_USD,
  SPOT_BOOK_PAIRS,
  SPOT_BOOKS_EVERY_MS,
  SPOT_BOOKS_STALE_AFTER_MS,
  SPOT_TIGHT_SPREAD_BP,
} from '../../../constants/spot';
import type { Block } from '../../../contracts/perps/overview';
import type { SpotBooksCopy, SpotDailyCopy, SpotRegistry } from '../../../contracts/spot/copies';
import type { SpotMarkets, SpotMarketsBooks, SpotMarketsBreadth, SpotMarketsDays, SpotMarketsPairs } from '../../../contracts/spot/markets';
import { SPOT_REASON } from '../../../contracts/spot/status';
import { gate } from '../../hip4/hip4.parts';
import { block, required, unavailableBecause, type Part } from '../../perps/perps.overview';
import { spotDayMarket, spotDaysPart } from '../section/spot.days';
import type { SpotModel } from '../section/spot.model';
import { gap, marketPart } from '../section/spot.parts';
import { marketsBooks, marketsBrackets, marketsBreadth, marketsDays, marketsGlance, marketsPairs } from './spot.markets.figures';

/*
 * The blocks of `GET /spot/markets`: each panel's figures, with what it was made of, how old that is and how far to
 * trust it. Pure: no I/O, no clock but the one given.
 */

/** The copies of one answer, each null when there is none. */
export interface SpotMarketsInput {
  model: SpotModel | null;
  registry: SpotRegistry | null;
  daily: SpotDailyCopy | null;
  dailyEnabled: boolean;
  books: SpotBooksCopy | null;
  booksEnabled: boolean;
  now: number;
}

const BOOK_RULES: SpotMarketsBooks['rules'] = {
  pairs: SPOT_BOOK_PAIRS,
  levels: SPOT_BOOK_LEVELS,
  orderUsd: SPOT_BOOK_ORDER_USD,
  bandBp: SPOT_BOOK_BAND_BP,
  tightBp: SPOT_TIGHT_SPREAD_BP,
  everyMs: SPOT_BOOKS_EVERY_MS,
};

/** A `bridged` flag is null while the details of a token are not read: the rows say the rest. */
const detailsGaps = (model: SpotModel, rows: Array<{ bridged: boolean | null }>): Part[] =>
  rows.some((row) => row.bridged === null) ? [gap(model, SPOT_REASON.DEPLOYERS_UNREAD)] : [];

/** The two panels made from the daily volumes: one reading of the copy, so they hold the same days and pairs. */
function dayBlocks({ model, daily, dailyEnabled, now }: SpotMarketsInput): { days: Block<SpotMarketsDays>; breadth: Block<SpotMarketsBreadth> } {
  const none = (reason: string) => ({ days: unavailableBecause<SpotMarketsDays>(reason), breadth: unavailableBecause<SpotMarketsBreadth>(reason) });
  if (!dailyEnabled) return none(SPOT_REASON.DAYS_OFF);
  if (!model) return none(SPOT_REASON.MARKET_NO_COPY);
  const days = daily ? spotDayMarket(model, daily, now) : null;
  if (!days) return none(SPOT_REASON.DAYS_NO_COPY);
  const part = spotDaysPart(days, model.pairs.length, now);
  return { days: block([part], () => marketsDays(model, days)), breadth: block([part], () => marketsBreadth(model, days)) };
}

function booksBlock({ model, registry, books, booksEnabled, now }: SpotMarketsInput, market: Part): Block<SpotMarketsBooks> {
  if (!booksEnabled) return unavailableBecause(SPOT_REASON.BOOKS_OFF);
  if (!model) return unavailableBecause(SPOT_REASON.MARKET_NO_COPY);
  const data = books ? marketsBooks(model, registry, books, now, BOOK_RULES) : null;
  const held = data?.rows.filter((row) => row.readAt !== null) ?? [];
  if (!data || held.length === 0) return unavailableBecause(SPOT_REASON.BOOKS_NO_COPY);

  const oldest = data.summary.readFrom as number;
  const unread = held.length < data.rows.length;
  const old = now - oldest > SPOT_BOOKS_STALE_AFTER_MS;
  const sources = [...new Set(held.map((row) => row.source as NonNullable<typeof row.source>))];
  const reasons = [...(unread ? [SPOT_REASON.BOOKS_UNREAD] : []), ...(old ? [SPOT_REASON.BOOKS_STALE] : [])];
  const part = gate(unread ? 'partial' : old ? 'stale' : 'ok', oldest, reasons, sources);
  return block([part, market], () => data, detailsGaps(model, data.rows));
}

function pairsBlock({ model, registry }: SpotMarketsInput, market: Part): Block<SpotMarketsPairs> {
  if (!model) return unavailableBecause(SPOT_REASON.MARKET_NO_COPY);
  const rows = marketsPairs(model, registry);
  return block([market], () => ({ rows }), detailsGaps(model, rows));
}

/** Every panel of the Markets tab from the copies of one moment. */
export function buildSpotMarkets(input: SpotMarketsInput): SpotMarkets {
  const { model, now } = input;
  const market = marketPart(model, now);
  const listed = (): SpotModel => required(model);
  return {
    asOf: now,
    glance: block([market], () => marketsGlance(listed())),
    ...dayBlocks(input),
    brackets: block([market], () => marketsBrackets(listed())),
    books: booksBlock(input, market),
    pairs: pairsBlock(input, market),
  };
}

/** False when no panel has anything to show: the route then answers 503. */
export function hasSpotMarketsData(markets: SpotMarkets): boolean {
  const { asOf: _asOf, ...blocks } = markets;
  return Object.values(blocks).some((panel) => panel.status !== 'unavailable');
}
