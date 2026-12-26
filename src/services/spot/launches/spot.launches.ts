import { SPOT_AUCTION_SLOT_MS, SPOT_DEPLOY_ACTIONS_STALE_AFTER_MS, SPOT_SALES_STALE_AFTER_MS } from '../../../constants/spot';
import type { Block } from '../../../contracts/perps/overview';
import type { PerpsSource } from '../../../contracts/perps/status';
import type { SpotRegistry } from '../../../contracts/spot/copies';
import type { SpotLaunchAuction, SpotLaunchesAnswer } from '../../../contracts/spot/launches';
import type { SpotAuction } from '../../../contracts/spot/overview';
import { SPOT_REASON } from '../../../contracts/spot/status';
import type { AuctionInfo, GasAuctionResponse } from '../../../types/auction.types';
import type { HypurrscanDeploy } from '../../../types/hypurrscanFeeds.types';
import { gate } from '../../hip4/hip4.parts';
import { block, blockNeedingAll, missingPart, required, unavailableBecause, type Part } from '../../perps/perps.overview';
import { ageStatus } from '../../perps/perps.reference';
import { spotAuction } from '../overview/spot.overview.feeds';
import { spotDeploys } from '../overview/spot.overview.market';
import type { SpotModel } from '../section/spot.model';
import { deployStatePart, gap, marketPart } from '../section/spot.parts';
import {
  launchBands,
  launchMonths,
  launchOutcomes,
  launchPaid,
  launchRefused,
  launchSalesRows,
  launchSlots,
  launchUnpaired,
} from './spot.launches.figures';
import { spotSlotIndex, spotStartHype } from './spot.launches.rule';
import { spotLaunchSales, spotSaleRef, type SpotLaunchSale } from './spot.launches.sales';

/*
 * The blocks of `GET /spot/launches`: each panel's figures, with what it was made of, how old that is and how far to
 * trust it. Pure: no I/O, no clock but the one given.
 */

/** The copies of one answer, each null when there is none. */
export interface SpotLaunchesInput {
  model: SpotModel | null;
  registry: SpotRegistry | null;
  /** The deploy state and when it was last read. */
  auction: { state: GasAuctionResponse; readAt: number | null } | null;
  /** The list of past sales and when it was last read. */
  sales: { list: AuctionInfo[]; readAt: number | null } | null;
  /** The held copy of the latest deploy actions, with the time it was fetched. */
  actions: { list: HypurrscanDeploy[]; readAt: number } | null;
  now: number;
}

/** The list of sales and the deploy actions: third-party lists our back keeps. */
const OUR_BACK: PerpsSource[] = ['liquidterminal'];

function salesPart(sales: SpotLaunchesInput['sales'], now: number): Part {
  if (!sales) return missingPart(SPOT_REASON.SALES_NO_COPY);
  const stale = sales.readAt !== null && ageStatus(sales.readAt, now, SPOT_SALES_STALE_AFTER_MS) === 'stale';
  return gate(stale ? 'stale' : 'ok', sales.readAt, stale ? [SPOT_REASON.SALES_STALE] : [], OUR_BACK);
}

/** What the slots are counted from: the start of the slot the deploy state shows, while it lasts what the rule says. */
function slotGrid(input: SpotLaunchesInput, auction: SpotAuction | null): { part: Part; anchorMs: number | null } {
  if (!input.auction || !auction) return { part: missingPart(SPOT_REASON.AUCTION_NO_COPY), anchorMs: null };
  if (auction.endAt - auction.startAt !== SPOT_AUCTION_SLOT_MS) return { part: missingPart(SPOT_REASON.SLOT_RULE_CHANGED), anchorMs: null };
  return { part: deployStatePart(input.auction.readAt, auction.endAt, input.now), anchorMs: auction.startAt };
}

const openSlot = (auction: SpotAuction): { startHype: number; sold: boolean } => ({ startHype: auction.startHype, sold: auction.soldHype !== null });

function newestToken({ model, registry }: SpotLaunchesInput): SpotLaunchAuction['newest'] {
  return model ? (spotDeploys(model, registry).data.rows[0] ?? null) : null;
}

/** The slot of the deploy state: the Overview's figures of it, its sale, the next slot and the latest token and sale. */
function auctionBlock(input: SpotLaunchesInput, auction: SpotAuction | null, sales: SpotLaunchSale[]): Block<SpotLaunchAuction> {
  if (!input.auction || !auction) return unavailableBecause(SPOT_REASON.AUCTION_NO_COPY);
  const newest = newestToken(input);
  const last = sales[sales.length - 1];
  const inSlot = sales.find((sale) => sale.currency === 'HYPE' && spotSlotIndex(sale.at, auction.startAt) === 0);
  const data: SpotLaunchAuction = {
    ...auction,
    // The list is ahead of the state while the state still shows a price: the slot's sale waits for the state.
    slotSale: auction.soldHype !== null && inSlot ? spotSaleRef(inSlot) : null,
    next: { startAt: auction.endAt, startHype: spotStartHype(auction.soldHype) },
    newest,
    lastSale: last && last.currency === 'HYPE' ? spotSaleRef(last) : null,
  };
  const optional = [
    salesPart(input.sales, input.now),
    marketPart(input.model, input.now),
    ...(newest && !newest.read ? [gap(input.model, SPOT_REASON.DETAILS_UNREAD)] : []),
  ];
  return block([deployStatePart(input.auction.readAt, auction.endAt, input.now)], () => data, optional);
}

/** Every panel of the Launches tab from the copies of one moment. */
export function buildSpotLaunches(input: SpotLaunchesInput): SpotLaunchesAnswer {
  const { model, actions, now } = input;
  const auction = input.auction ? spotAuction(input.auction.state, input.sales?.list ?? null, now) : null;
  const grid = slotGrid(input, auction);
  const sales = input.sales ? spotLaunchSales(model, input.sales.list) : [];
  const market = marketPart(model, now);
  const list = salesPart(input.sales, now);
  const listed = (): SpotModel => required(model);

  return {
    asOf: now,
    auction: auctionBlock(input, auction, sales),
    slots: blockNeedingAll([grid.part, list], () => launchSlots(sales, required(grid.anchorMs), openSlot(required(auction))), [market]),
    paid: block([list], () => launchPaid(sales, now)),
    months: block([list], () => launchMonths(sales, grid.anchorMs), [grid.part]),
    bands: block([list], () => launchBands(sales)),
    outcomes: blockNeedingAll([market, list], () => launchOutcomes(listed(), sales, now)),
    refused: refusedBlock(actions, now),
    unpaired: unpairedBlock(input, [market, list], sales),
    sales: blockNeedingAll([market, list], () => launchSalesRows(listed(), sales, grid.anchorMs), [grid.part]),
  };
}

/** The tokens sold in 30 days: `partial` while the details of a row's token are not read. */
function unpairedBlock({ model, registry, now }: SpotLaunchesInput, parts: Part[], sales: SpotLaunchSale[]): SpotLaunchesAnswer['unpaired'] {
  const data = model ? launchUnpaired(model, registry, sales, now) : null;
  const unread = data?.rows.some((row) => row.maxSupplyReason === 'details_unread');
  return blockNeedingAll(parts, () => required(data), unread ? [gap(model, SPOT_REASON.DETAILS_UNREAD)] : []);
}

function refusedBlock(actions: SpotLaunchesInput['actions'], now: number): SpotLaunchesAnswer['refused'] {
  if (!actions) return unavailableBecause(SPOT_REASON.DEPLOY_ACTIONS_NO_COPY);
  const status = ageStatus(actions.readAt, now, SPOT_DEPLOY_ACTIONS_STALE_AFTER_MS);
  const part = gate(status, actions.readAt, status === 'stale' ? [SPOT_REASON.DEPLOY_ACTIONS_STALE] : [], OUR_BACK);
  return block([part], () => launchRefused(actions.list));
}

/** False when no panel has anything to show: the route then answers 503. */
export function hasSpotLaunchesData(answer: SpotLaunchesAnswer): boolean {
  const { asOf: _asOf, ...blocks } = answer;
  return Object.values(blocks).some((panel) => panel.status !== 'unavailable');
}
