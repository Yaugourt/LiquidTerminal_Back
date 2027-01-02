/**
 * Parameters of the Exposure page of the Traders section: the copy the positioning loop keeps of each cohort member's
 * open positions, and how the page cuts them. Everything the page shows comes from that one copy and from our own
 * liquidation table; the page starts no upstream read.
 */

/**
 * The open positions of the cohort's members at the last tick (at most 80 wallets, about 250 bytes a position as
 * compact JSON). Versioned: a deploy never reads another shape. Kept `POSITIONING_COPY_KEEP_S`, like the members copy.
 */
export const POSITIONING_POSITIONS_KEY = 'positioning:positions:v1';

/** Leverage buckets of the page, [min, max] in whole leverage steps; the last has no upper bound. */
export const EXPOSURE_LEVERAGE_BUCKETS = [
  { key: '1to3', min: 1, max: 3 },
  { key: '4to5', min: 4, max: 5 },
  { key: '6to10', min: 6, max: 10 },
  { key: '11to20', min: 11, max: 20 },
  { key: '21plus', min: 21, max: null },
] as const;
export type ExposureLeverageKey = (typeof EXPOSURE_LEVERAGE_BUCKETS)[number]['key'];

/** Distance-to-liquidation buckets, as fractions of the mark price: [min, max). Only distances up to 100 % are bucketed. */
export const EXPOSURE_DISTANCE_BUCKETS = [
  { key: 'under5', min: 0, max: 0.05 },
  { key: '5to10', min: 0.05, max: 0.1 },
  { key: '10to20', min: 0.1, max: 0.2 },
  { key: '20to50', min: 0.2, max: 0.5 },
  { key: '50to100', min: 0.5, max: 1 },
] as const;
export type ExposureDistanceKey = (typeof EXPOSURE_DISTANCE_BUCKETS)[number]['key'];
/** A distance above this is not bucketed: with cross margin the price depends on the whole account, so it is only indicative. */
export const EXPOSURE_DISTANCE_MAX = 1;
