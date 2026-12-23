import {
  SPOT_AUCTION_STALE_AFTER_MS,
  SPOT_DAYS_LATE_AFTER_MS,
  SPOT_DAY_MS,
  SPOT_FEES_STALE_AFTER_MS,
  SPOT_MARKET_STALE_AFTER_MS,
} from '../../../constants/spot';
import type { PerpsSource } from '../../../contracts/perps/status';
import type { SpotDailyCopy, SpotHolderChecks, SpotRegistry } from '../../../contracts/spot/copies';
import type { SpotAuction, SpotDays, SpotFees, SpotOverview, SpotTokens } from '../../../contracts/spot/overview';
import { SPOT_REASON } from '../../../contracts/spot/status';
import type { Block } from '../../../contracts/perps/overview';
import type { AuctionInfo, GasAuctionResponse } from '../../../types/auction.types';
import type { FeeData } from '../../../types/fees.types';
import { gate } from '../../hip4/hip4.parts';
import { block, blockNeedingAll, missingPart, required, unavailableBecause, type Part } from '../../perps/perps.overview';
import { ageStatus } from '../../perps/perps.reference';
import { lastCompleteDay } from '../section/spot.daily';
import type { SpotModel } from '../section/spot.model';
import { spotAuction, spotDays, spotFees, type SpotDaysRead } from './spot.overview.feeds';
import { spotBridged, spotDeploys, spotGlance, spotMovers, spotQuotes, spotTokens } from './spot.overview.market';

/*
 * The blocks of `GET /spot/overview`: each panel's figures, with what it was made of, how old that is and how far to
 * trust it. Pure: no I/O, no clock but the one given.
 */

/** The copies of one answer, each null when there is none. */
export interface SpotOverviewInput {
  model: SpotModel | null;
  registry: SpotRegistry | null;
  holders: SpotHolderChecks | null;
  holdersEnabled: boolean;
  daily: SpotDailyCopy | null;
  dailyEnabled: boolean;
  fees: FeeData[] | null;
  auction: { state: GasAuctionResponse; readAt: number | null } | null;
  sales: AuctionInfo[] | null;
  now: number;
}

const HYPERLIQUID: PerpsSource[] = ['hyperliquid'];
/** The fee series and the list of past sales: third-party lists our back keeps. */
const OUR_BACK: PerpsSource[] = ['liquidterminal'];

/** The market reading as an input of a block: `stale` past three minutes, `partial` when a traded pair has no price. */
function marketPart(model: SpotModel | null, now: number): Part {
  if (!model) return missingPart(SPOT_REASON.MARKET_NO_COPY);
  const age = ageStatus(model.readAt, now, SPOT_MARKET_STALE_AFTER_MS);
  const unpriced = model.pairs.some((pair) => !model.quotePrices.has(pair.quote.index) && (pair.volumeQuote ?? 0) > 0);
  const reasons = [...(age === 'stale' ? [SPOT_REASON.MARKET_STALE] : []), ...(unpriced ? [SPOT_REASON.PAIRS_UNPRICED] : [])];
  return gate(age === 'stale' ? 'stale' : unpriced ? 'partial' : 'ok', model.readAt, reasons, HYPERLIQUID);
}

/** A gap in an otherwise readable block: the figures cover the rest. It keeps the market's time, the live input. */
const gap = (model: SpotModel | null, reason: string): Part => gate('partial', model?.readAt ?? null, [reason], []);

/** The registry as an input: missing until one listed token is known. */
function registryPart(model: SpotModel | null, registry: SpotRegistry | null): Part {
  const known = registry ? (model?.tokens ?? []).filter((token) => registry.tokens[token.tokenId]).length : 0;
  if (known === 0) return missingPart(SPOT_REASON.DEPLOYERS_UNREAD);
  const unread = (model?.tokens.length ?? 0) - known;
  return unread > 0 ? gap(model, SPOT_REASON.DEPLOYERS_UNREAD) : gate('ok', model?.readAt ?? null, [], HYPERLIQUID);
}

function tokensBlock(input: SpotOverviewInput, market: Part): Block<SpotTokens> {
  const { model, registry, holders, holdersEnabled, now } = input;
  if (!model) return unavailableBecause(SPOT_REASON.MARKET_NO_COPY);
  const data = spotTokens(model, registry, holdersEnabled ? holders : null, now);
  const reasons = new Set(data.rows.map((row) => row.marketCap.reason));
  const gaps = [
    ...(reasons.has('details_unread') ? [gap(model, SPOT_REASON.DETAILS_UNREAD)] : []),
    ...(reasons.has('holders_unread') ? [gap(model, holdersEnabled ? SPOT_REASON.HOLDERS_UNREAD : SPOT_REASON.HOLDERS_OFF)] : []),
  ];
  return block([market], () => data, gaps);
}

/** The day that just ended may be missing while the pass after midnight runs; past an hour it is late. */
function daysPart(read: SpotDaysRead, now: number): Part {
  const late = read.lastDay < lastCompleteDay(now) && now % SPOT_DAY_MS > SPOT_DAYS_LATE_AFTER_MS;
  const unread = read.data.pairsRead < read.data.pairsTotal;
  const reasons = [...(late ? [SPOT_REASON.DAYS_STALE] : []), ...(unread ? [SPOT_REASON.DAYS_PAIRS_UNREAD] : [])];
  return gate(unread ? 'partial' : late ? 'stale' : 'ok', read.readAt, reasons, read.sources);
}

function daysBlock({ model, daily, dailyEnabled, now }: SpotOverviewInput): Block<SpotDays> {
  if (!dailyEnabled) return unavailableBecause(SPOT_REASON.DAYS_OFF);
  if (!model) return unavailableBecause(SPOT_REASON.MARKET_NO_COPY);
  const read = daily ? spotDays(model, daily, now) : null;
  if (!read) return unavailableBecause(SPOT_REASON.DAYS_NO_COPY);
  return block([daysPart(read, now)], () => read.data);
}

function feesBlock({ fees, now }: SpotOverviewInput): Block<SpotFees> {
  if (!fees) return unavailableBecause(SPOT_REASON.FEES_NO_COPY);
  const data = spotFees(fees);
  if (!data) return unavailableBecause(SPOT_REASON.FEES_NO_WINDOW);
  const status = ageStatus(data.to, now, SPOT_FEES_STALE_AFTER_MS);
  return block([gate(status, data.to, status === 'stale' ? [SPOT_REASON.FEES_STALE] : [], OUR_BACK)], () => data);
}

function auctionBlock({ auction, sales, now }: SpotOverviewInput): Block<SpotAuction> {
  const data = auction ? spotAuction(auction.state, sales, now) : null;
  if (!auction || !data) return unavailableBecause(SPOT_REASON.AUCTION_NO_COPY);
  // A slot that has ended, and still shown, is an old state whatever its read time says.
  const old = (auction.readAt !== null && now - auction.readAt > SPOT_AUCTION_STALE_AFTER_MS) || now - data.endAt > SPOT_AUCTION_STALE_AFTER_MS;
  const state = gate(old ? 'stale' : 'ok', auction.readAt, old ? [SPOT_REASON.AUCTION_STALE] : [], HYPERLIQUID);
  const list = sales ? gate('ok', auction.readAt, [], OUR_BACK) : missingPart(SPOT_REASON.SALES_NO_COPY);
  return block([state], () => data, [list]);
}

/** Every panel of the Overview from the copies of one moment. */
export function buildSpotOverview(input: SpotOverviewInput): SpotOverview {
  const { model, registry, now } = input;
  const market = marketPart(model, now);
  const listed = (): SpotModel => required(model);
  const known = registryPart(model, registry);
  const unreadLatest = model !== null && spotDeploys(model, registry).rows.some((row) => !row.read);
  return {
    asOf: now,
    glance: block([market], () => spotGlance(listed())),
    fees: feesBlock(input),
    days: daysBlock(input),
    movers: block([market], () => spotMovers(listed())),
    tokens: tokensBlock(input, market),
    quotes: block([market], () => spotQuotes(listed())),
    bridged: blockNeedingAll([market, known], () => spotBridged(listed(), required(registry))),
    deploys: block([market], () => spotDeploys(listed(), registry), unreadLatest ? [gap(model, SPOT_REASON.DETAILS_UNREAD)] : []),
    auction: auctionBlock(input),
  };
}

/** False when no panel has anything to show: the route then answers 503. */
export function hasSpotData(overview: SpotOverview): boolean {
  const { asOf: _asOf, ...blocks } = overview;
  return Object.values(blocks).some((panel) => panel.status !== 'unavailable');
}
