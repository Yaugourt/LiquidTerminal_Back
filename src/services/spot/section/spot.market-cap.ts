import {
  SPOT_BRIDGE_DEPLOYERS,
  SPOT_DAY_MS,
  SPOT_HOLDER_CHECK_MAX_AGE_MS,
  SPOT_HYPE_SYSTEM_ADDRESS,
  SPOT_HYPE_TOKEN_INDEX,
  SPOT_NEW_TOKEN_DAYS,
  SPOT_ONE_HOLDER_SHARE,
  SPOT_PLACEHOLDER_TOLERANCE,
  SPOT_RESERVE_SUPPLY_GAP,
} from '../../../constants/spot';
import type { SpotHolderCheck, SpotTokenRecord } from '../../../contracts/spot/copies';
import type { SpotCapReason, SpotMarketCap } from '../../../contracts/spot/overview';
import { systemAddressOf } from '../bridgeReserve.service';
import type { SpotToken, SpotTokenMarket } from './spot.model';

/*
 * THE market cap rule of the Spot section, one function for every page: a cap is given only when the supply can be
 * checked, else the first reason of `SPOT_CAP_REASONS` that holds. It is never an estimate. Pure.
 */

const BRIDGE_DEPLOYERS: ReadonlySet<string> = new Set(SPOT_BRIDGE_DEPLOYERS.map((deployer) => deployer.address));

export const isBridged = (record: SpotTokenRecord): boolean => record.deployer !== null && BRIDGE_DEPLOYERS.has(record.deployer);

/** Whole days since the deploy, while the token is new; null once it is not, or when it has no deploy time (genesis). */
export function newTokenAgeDays(record: SpotTokenRecord, now: number): number | null {
  if (record.deployedAt === null) return null;
  const age = Math.max(0, Math.floor((now - record.deployedAt) / SPOT_DAY_MS));
  return age < SPOT_NEW_TOKEN_DAYS ? age : null;
}

/** Where a token crosses to HyperEVM. */
export const spotSystemAddress = (index: number): string => (index === SPOT_HYPE_TOKEN_INDEX ? SPOT_HYPE_SYSTEM_ADDRESS : systemAddressOf(index));

/** A check still says something of the list: `SPOT_HOLDER_CHECK_MAX_AGE_MS` old at most. */
export const currentCheck = (check: SpotHolderCheck | undefined, now: number): SpotHolderCheck | null =>
  check && now - check.checkedAt <= SPOT_HOLDER_CHECK_MAX_AGE_MS ? check : null;

/** The technical maximum of a supply: 2^64 units of the token's smallest division. */
export function isPlaceholder(supply: number | null, weiDecimals: number): boolean {
  if (supply === null) return false;
  const maximum = 2 ** 64 / 10 ** weiDecimals;
  return Math.abs(supply - maximum) <= maximum * SPOT_PLACEHOLDER_TOLERANCE;
}

const noCap = (reason: SpotCapReason, largestHolderShare: number | null = null): SpotMarketCap => ({ usd: null, reason, largestHolderShare });

/**
 * The cap of a token: circulating supply x price of its USDC pair, both from the same reading; or why there is none.
 * `market` is null for a token that is the base of no pair; `record` and `holders` are undefined when not read. A
 * record read from a sale says nothing of the supply: the details still count as unread.
 */
export function spotMarketCap(token: SpotToken, market: SpotTokenMarket | null, record: SpotTokenRecord | undefined, holders: SpotHolderCheck | undefined, now: number): SpotMarketCap {
  if (!record || record.source === 'sale') return noCap('details_unread');
  const circulating = market?.pairs[0]?.circulating ?? null;
  if (isPlaceholder(record.maxSupply, token.weiDecimals) || isPlaceholder(circulating, token.weiDecimals)) return noCap('placeholder_supply');
  if (isBridged(record)) return noCap('bridged');
  if (newTokenAgeDays(record, now) !== null) return noCap('new_token');
  const pair = market?.usdcPair;
  if (!pair || pair.midPx === null || !pair.circulating) return noCap('no_price');
  const check = currentCheck(holders, now);
  if (!check) return noCap('holders_unread');
  // Without a total supply the two cannot be told apart: the reserve is then assumed counted.
  const stillCounted = pair.total === null || pair.circulating >= pair.total * (1 - SPOT_RESERVE_SUPPLY_GAP);
  if (check.systemBalance > 0 && stillCounted) return noCap('system_reserve', check.largestShare);
  if (check.largestShare > SPOT_ONE_HOLDER_SHARE) return noCap('one_holder', check.largestShare);
  return { usd: pair.circulating * pair.midPx, reason: null, largestHolderShare: null };
}
