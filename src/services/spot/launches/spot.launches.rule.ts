import {
  SPOT_AUCTION_FLOOR_HYPE,
  SPOT_AUCTION_SLOT_MS,
  SPOT_RULE_TOLERANCE_HYPE,
  SPOT_RULE_TOLERANCE_SHARE,
} from '../../../constants/spot';

/*
 * The rule of the deploy auction's slots, applied to the past sales: the slots are counted from `anchorMs`, the start of
 * the open one (slot 0; the past ones are negative), each `SPOT_AUCTION_SLOT_MS` long. Pure.
 */

/** A sale paid in HYPE, as the rule needs it. */
export interface SpotSlotSale {
  at: number;
  paidHype: number;
}

export interface SpotSlotPlace {
  /** The slot it was made in, 0 the open one. */
  index: number;
  startAt: number;
  soldAfterMs: number;
  /** The start price of its slot by the rule; null when the sale shows the rule did not hold. */
  startHype: number | null;
  /** What the rule gives at the instant of the sale. */
  ruleHype: number;
  offRule: boolean;
}

export const spotSlotIndex = (at: number, anchorMs: number): number => Math.floor((at - anchorMs) / SPOT_AUCTION_SLOT_MS);

/** The start price of a slot: twice the price of the previous slot when that one sold, never under the floor. */
export const spotStartHype = (previousPaidHype: number | null): number =>
  previousPaidHype === null ? SPOT_AUCTION_FLOOR_HYPE : Math.max(SPOT_AUCTION_FLOOR_HYPE, 2 * previousPaidHype);

/** Each sale (given oldest first) in its slot, with what the rule says of it. */
export function placeSpotSales<T extends SpotSlotSale>(sales: readonly T[], anchorMs: number): Array<{ sale: T; place: SpotSlotPlace }> {
  let previous: { index: number; paidHype: number } | null = null;
  return sales.map((sale) => {
    const index = spotSlotIndex(sale.at, anchorMs);
    const startAt = anchorMs + index * SPOT_AUCTION_SLOT_MS;
    const start = spotStartHype(previous?.index === index - 1 ? previous.paidHype : null);
    const ruleHype = start - (start - SPOT_AUCTION_FLOOR_HYPE) * ((sale.at - startAt) / SPOT_AUCTION_SLOT_MS);
    // A slot is sold at most once: a second sale in one is off the rule too.
    const offRule = previous?.index === index || Math.abs(ruleHype - sale.paidHype) > Math.max(SPOT_RULE_TOLERANCE_SHARE * sale.paidHype, SPOT_RULE_TOLERANCE_HYPE);
    previous = { index, paidHype: sale.paidHype };
    return { sale, place: { index, startAt, soldAfterMs: sale.at - startAt, startHype: offRule ? null : start, ruleHype, offRule } };
  });
}
