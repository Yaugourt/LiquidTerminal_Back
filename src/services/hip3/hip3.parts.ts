import { HIP3_METAS_STALE_AFTER_MS, HIP3_REGISTRATIONS_STALE_AFTER_MS } from '../../constants/hip3';
import { RETIRED_STABLECOIN_INDEX } from '../../constants/retired-stablecoin';
import { PERPS_CAPS_STALE_AFTER_MS, PERPS_CATEGORIES_STALE_AFTER_MS } from '../../constants/perps.cache';
import type { Hip3Collateral, Hip3Fees } from '../../contracts/hip3/digest';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Block } from '../../contracts/perps/overview';
import { PERPS_REASON } from '../../contracts/perps/status';
import { HIP3_STALE_AFTER_MS, NATIVE_STALE_AFTER_MS } from '../perps/perps.health';
import { missingPart, referencePart, type Part } from '../perps/perps.overview';
import type { PerpsSnapshot } from '../perps/perps.snapshot.service';
import { HIP3_READ_EVERY_MS } from './hip3-universe.service';
import { registrationsHealth, type RegistrationsView } from './hip3.registrations';

/*
 * The inputs of the HIP-3 blocks as `Part`s (a status, a read time, a source and the reasons it is not `ok`), shared by
 * every route of the section so that the same copy is judged the same way on every page. Pure: no I/O, no clock but
 * the one given. A block is made of its parts by `block` and `blockNeedingAll` (`perps.overview.ts`).
 */

/** A provider tour older than three of its periods is `stale`. */
const FEES_STALE_AFTER_MS = 3 * HIP3_READ_EVERY_MS;

export const gate = (status: Part['status'], readAt: number | null, reasons: string[], source: Part['source']): Part => ({ status, readAt, source, reasons });

/** A block served by a reader is an input of another block as it stands: same status, read time, source and reasons. */
export const partOf = (block: Block<unknown>): Part => ({ status: block.status, readAt: block.readAt, source: block.source, reasons: block.reasons });

/** Hyperliquid's HIP-3 contexts as an input of a block: `unavailable` when the snapshot holds none. */
export function hip3Part(snapshot: PerpsSnapshot | null, now: number): Part {
  if (!snapshot || !snapshot.perps.sources.hip3 || !snapshot.universe) return missingPart(PERPS_REASON.HIP3_NO_COPY);
  const at = snapshot.inputs.hip3At;
  const stale = at !== null && now - at > HIP3_STALE_AFTER_MS;
  // The data indexer's last tour fills the rows of a market that had no live frame yet (those rows are `stale`).
  const referenceUsed = snapshot.perps.rows.some((row) => row.stale);
  return gate(stale ? 'stale' : 'ok', at, stale ? [PERPS_REASON.HIP3_STALE] : [], referenceUsed ? ['hyperliquid', 'hypedexer'] : ['hyperliquid']);
}

/** Hyperliquid's native contexts as an optional input (the shares of all perps and the native column need them). */
export function nativePart(snapshot: PerpsSnapshot | null, now: number): Part {
  if (!snapshot || !snapshot.perps.sources.native) return missingPart(PERPS_REASON.NATIVE_NO_COPY);
  const at = snapshot.inputs.nativeAt;
  const stale = at !== null && now - at > NATIVE_STALE_AFTER_MS;
  return gate(stale ? 'stale' : 'ok', at, stale ? [PERPS_REASON.NATIVE_STALE] : [], ['hyperliquid']);
}

/**
 * The shared `allPerpMetas` copy as an optional input. It is Hyperliquid's answer, relayed unchanged by the data
 * indexer when that is up; the copy does not record which path answered, so the source is Hyperliquid.
 */
export function metasPart(readAt: number | null, now: number): Part {
  if (readAt === null) return missingPart(HIP3_REASON.METAS_NO_COPY);
  const stale = now - readAt > HIP3_METAS_STALE_AFTER_MS;
  return gate(stale ? 'stale' : 'ok', readAt, stale ? [HIP3_REASON.METAS_STALE] : [], ['hyperliquid']);
}

/**
 * The data indexer's fees of a group of markets (`listed` of them) as an optional input: not read at all, read for
 * part of the live markets, or read.
 */
export function feesPart(fees: Hip3Fees, listed: number, readAt: number | null, now: number): Part {
  if (fees.usd === null) return missingPart(HIP3_REASON.FEES_NOT_READ);
  const stale = readAt !== null && now - readAt > FEES_STALE_AFTER_MS;
  if (fees.markets < listed) return gate('partial', readAt, [HIP3_REASON.FEES_PERIMETER_PARTIAL], ['hypedexer']);
  return gate(stale ? 'stale' : 'ok', readAt, stale ? [HIP3_REASON.FEES_STALE] : [], ['hypedexer']);
}

/** The caps copy as the market snapshot carries it (the full names of the DEX, the cap of each market) as an optional input. */
export const capsPart = (snapshot: PerpsSnapshot | null, now: number): Part =>
  referencePart(snapshot?.reference.caps ?? null, now, PERPS_CAPS_STALE_AFTER_MS, { missing: PERPS_REASON.CAPS_NO_COPY, stale: PERPS_REASON.CAPS_STALE });

/** The categories copy as the market snapshot carries it (the category of each HIP-3 market) as an optional input. */
export const categoriesPart = (snapshot: PerpsSnapshot | null, now: number): Part =>
  referencePart(snapshot?.reference.categories ?? null, now, PERPS_CATEGORIES_STALE_AFTER_MS, { missing: PERPS_REASON.CATEGORIES_NO_COPY, stale: PERPS_REASON.CATEGORIES_STALE });

/** The spot token names as an optional input of a block that shows collaterals: needed only when there is a collateral to name (the retired stablecoin never is). */
export function tokenNamesPart(collaterals: readonly Hip3Collateral[], readAt: number | null): Part[] {
  if (collaterals.length === 0) return [];
  if (readAt === null || collaterals.some((entry) => entry.symbol === null && entry.tokenId !== RETIRED_STABLECOIN_INDEX)) return [missingPart(HIP3_REASON.COLLATERAL_NAME_UNKNOWN)];
  return [gate('ok', readAt, [], ['hyperliquid'])];
}

/** The registrations digest as an input that only dates things (the creation of a DEX): missing, stale or fine. */
export function registrationsDatePart(view: RegistrationsView | null, now: number): Part {
  if (!view) return missingPart(HIP3_REASON.REGISTRATIONS_NO_COPY);
  const stale = now - view.readAt > HIP3_REGISTRATIONS_STALE_AFTER_MS;
  return gate(stale ? 'stale' : 'ok', view.readAt, stale ? [HIP3_REASON.REGISTRATIONS_STALE] : [], ['liquidterminal']);
}

/** The registrations digest as an input that counts: as above, and `partial` when rows were unreadable or dropped (the counts are lower bounds). */
export function registrationsCountPart(view: RegistrationsView | null, now: number): Part {
  if (!view) return missingPart(HIP3_REASON.REGISTRATIONS_NO_COPY);
  const health = registrationsHealth(view, now, view.droppedRows > 0);
  return gate(health.status, view.readAt, health.reasons, ['liquidterminal']);
}
