import { HIP3_GAP_THRESHOLD_BP, HIP3_METAS_STALE_AFTER_MS, HIP3_REGISTRATIONS_STALE_AFTER_MS } from '../../constants/hip3';
import { PERPS_CAPS_STALE_AFTER_MS } from '../../constants/perps.cache';
import type { AuctionCopy } from '../../contracts/hip3/auctions';
import type { Hip3Digest } from '../../contracts/hip3/digest';
import type { Hip3RegistrationsOverview } from '../../contracts/hip3/registrations';
import type { Hip3ByDex, Hip3Halted, Hip3Overview, Hip3OracleGap, NotBuiltBlock } from '../../contracts/hip3/overview';
import { HIP3_REASON } from '../../contracts/hip3/status';
import { PERPS_REASON } from '../../contracts/perps/status';
import { block, blockNeedingAll, missingPart, referencePart, required, type Part } from '../perps/perps.overview';
import type { Block } from '../../contracts/perps/overview';
import { HIP3_STALE_AFTER_MS, NATIVE_STALE_AFTER_MS } from '../perps/perps.health';
import { HIP3_READ_EVERY_MS } from './hip3-universe.service';
import type { PerpsSnapshot } from '../perps/perps.snapshot.service';
import { auctionCurrentBlock } from './hip3.auction';
import type { Hip3DigestBuild } from './hip3.digest';
import { registrationsHealth, registrationsOverviewData, type RegistrationsView } from './hip3.registrations';

/*
 * The blocks of `GET /hip3/overview`, built from the digest of one market snapshot. Pure: no I/O, no clock but the
 * one given. A figure no input can give is null, a block no input can give is `unavailable`. The block a later unit
 * fills (`history`) is `unavailable` and says which unit brings it.
 */

/** What the answer is made from, each input null when there is none. */
export interface Hip3OverviewInput {
  snapshot: PerpsSnapshot | null;
  /** The digest of that snapshot; null when it holds no HIP-3 universe. */
  built: Hip3DigestBuild | null;
  /** When the `allPerpMetas` copy was fetched; null when this process holds none. */
  metasReadAt: number | null;
  /** When the spot token table was read; null when there is none. */
  tokenNamesReadAt: number | null;
  /** The registrations digest, as the routes read it; null when there is none. */
  registrations: RegistrationsView | null;
  /** The deploy auction copy, as the routes read it; null when there is none. */
  auction: AuctionCopy | null;
  /** Whether the data indexer's past auctions are switched on (they only fill `lastCleared` and the outcome of an ended slot). */
  auctionHistoryEnabled: boolean;
  now: number;
}

/** A provider tour older than three of its periods is `stale`. */
const FEES_STALE_AFTER_MS = 3 * HIP3_READ_EVERY_MS;

const gate = (status: Part['status'], readAt: number | null, reasons: string[], source: Part['source']): Part => ({ status, readAt, source, reasons });

/** Hyperliquid's HIP-3 contexts as an input of a block: `unavailable` when the snapshot holds none. */
function hip3Part(snapshot: PerpsSnapshot | null, now: number): Part {
  if (!snapshot || !snapshot.perps.sources.hip3 || !snapshot.universe) return missingPart(PERPS_REASON.HIP3_NO_COPY);
  const at = snapshot.inputs.hip3At;
  const stale = at !== null && now - at > HIP3_STALE_AFTER_MS;
  // The data indexer's last tour fills the rows of a market that had no live frame yet (those rows are `stale`).
  const referenceUsed = snapshot.perps.rows.some((row) => row.stale);
  return gate(stale ? 'stale' : 'ok', at, stale ? [PERPS_REASON.HIP3_STALE] : [], referenceUsed ? ['hyperliquid', 'hypedexer'] : ['hyperliquid']);
}

/** Hyperliquid's native contexts as an optional input (the shares of all perps and the native column need them). */
function nativePart(snapshot: PerpsSnapshot | null, now: number): Part {
  if (!snapshot || !snapshot.perps.sources.native) return missingPart(PERPS_REASON.NATIVE_NO_COPY);
  const at = snapshot.inputs.nativeAt;
  const stale = at !== null && now - at > NATIVE_STALE_AFTER_MS;
  return gate(stale ? 'stale' : 'ok', at, stale ? [PERPS_REASON.NATIVE_STALE] : [], ['hyperliquid']);
}

/**
 * The shared `allPerpMetas` copy as an optional input. It is Hyperliquid's answer, relayed unchanged by the data
 * indexer when that is up; the copy does not record which path answered, so the source is Hyperliquid.
 */
function metasPart(readAt: number | null, now: number): Part {
  if (readAt === null) return missingPart(HIP3_REASON.METAS_NO_COPY);
  const stale = now - readAt > HIP3_METAS_STALE_AFTER_MS;
  return gate(stale ? 'stale' : 'ok', readAt, stale ? [HIP3_REASON.METAS_STALE] : [], ['hyperliquid']);
}

/** The data indexer's fees as an optional input: not read at all, read for part of the live markets, or read. */
function feesPart(digest: Hip3Digest, readAt: number | null, now: number): Part {
  const { markets, fees } = digest.totals;
  if (fees.usd === null) return missingPart(HIP3_REASON.FEES_NOT_READ);
  const stale = readAt !== null && now - readAt > FEES_STALE_AFTER_MS;
  if (fees.markets < markets.listed) return gate('partial', readAt, [HIP3_REASON.FEES_PERIMETER_PARTIAL], ['hypedexer']);
  return gate(stale ? 'stale' : 'ok', readAt, stale ? [HIP3_REASON.FEES_STALE] : [], ['hypedexer']);
}

/** The caps copy (full names of the halted DEX) as an optional input. */
const capsPart = (snapshot: PerpsSnapshot | null, now: number): Part =>
  referencePart(snapshot?.reference.caps ?? null, now, PERPS_CAPS_STALE_AFTER_MS, { missing: PERPS_REASON.CAPS_NO_COPY, stale: PERPS_REASON.CAPS_STALE });

/** The spot token names as an optional input of the halted block: needed only when a DEX has a collateral to name. */
function tokenNamesPart(digest: Hip3Digest, readAt: number | null): Part[] {
  const collaterals = digest.dexes.filter((entry) => entry.status === 'halted').flatMap((entry) => (entry.collateral ? [entry.collateral] : []));
  if (collaterals.length === 0) return [];
  if (readAt === null || collaterals.some((entry) => entry.symbol === null)) return [missingPart(HIP3_REASON.COLLATERAL_NAME_UNKNOWN)];
  return [gate('ok', readAt, [], ['hyperliquid'])];
}

const unavailable = <T>(reason: string): Block<T> => ({ status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null });
const notBuilt = (reason: string): NotBuiltBlock => unavailable<never>(reason);

/** The registrations digest as an optional input of the halted block: it only gives the creation date of a DEX. */
function createdPart(view: RegistrationsView | null, now: number, halted: number): Part[] {
  if (halted === 0) return [];
  if (!view) return [missingPart(HIP3_REASON.REGISTRATIONS_NO_COPY)];
  const stale = now - view.readAt > HIP3_REGISTRATIONS_STALE_AFTER_MS;
  return [gate(stale ? 'stale' : 'ok', view.readAt, stale ? [HIP3_REASON.REGISTRATIONS_STALE] : [], ['liquidterminal'])];
}

/** The `registrations` block: the latest registered markets and the counts, `unavailable` without a digest. */
function registrationsBlock(view: RegistrationsView | null, now: number): Block<Hip3RegistrationsOverview> {
  if (!view) return unavailable(HIP3_REASON.REGISTRATIONS_NO_COPY);
  const health = registrationsHealth(view, now, view.droppedRows > 0);
  return block([gate(health.status, view.readAt, health.reasons, ['liquidterminal'])], () => registrationsOverviewData(view));
}

/** The data of `byDex`: every DEX of the digest, the gap figures left to `oracleGap`. */
function byDexData(digest: Hip3Digest): Hip3ByDex {
  return { rows: digest.dexes.map(({ gap: _gap, ...row }) => ({ ...row, spark: null })) };
}

/** The data of `oracleGap`: every active DEX, then all of them. A halted DEX has no live market and no entry. */
function oracleGapData(digest: Hip3Digest): Hip3OracleGap {
  return {
    thresholdBp: HIP3_GAP_THRESHOLD_BP,
    all: digest.gap,
    dexes: digest.dexes.filter((entry) => entry.status === 'active').map((entry) => ({ dex: entry.dex, ...entry.gap })),
  };
}

/** The data of `halted`: the DEX with no tradable market, 0 volume and open interest as facts. */
function haltedData(digest: Hip3Digest, createdAt: (dex: string) => number | null): Hip3Halted {
  return {
    rows: digest.dexes
      .filter((entry) => entry.status === 'halted')
      .map((entry) => ({
        dex: entry.dex,
        fullName: entry.fullName,
        collateral: entry.collateral,
        marketsListed: entry.markets.listed,
        volumeUsd: entry.volumeUsd,
        oiUsd: entry.oiUsd,
        createdAt: createdAt(entry.dex),
        haltedSince: null,
      })),
  };
}

/**
 * The HIP-3 Overview for a snapshot and the copies beside it, any of which may be missing.
 *
 * - `glance`, `byDex`, `oracleGap` and `halted` need Hyperliquid's HIP-3 contexts: `unavailable` without them;
 * - `glance` takes the native contexts as an optional input (without them the native column and the shares are null,
 *   `partial`) and the data indexer's fees likewise;
 * - `byDex` and `halted` take the full names (caps copy), the collateral, growth mode and fee scale (`allPerpMetas`
 *   copy) as optional inputs, `partial` without them; `halted` the token names as well;
 * - `halted` takes the registrations digest as well, for the date each DEX was created;
 * - `registrations` needs the digest alone: its figures do not depend on the market snapshot;
 * - `auction` stands on Hyperliquid's read of the deploy auction alone (the data indexer's past auctions only add the last cleared price);
 * - `history` is not built yet.
 */
export function buildHip3Overview(input: Hip3OverviewInput): Hip3Overview {
  const { snapshot, built, now } = input;
  const hip3 = hip3Part(snapshot, now);
  const digest = built?.digest ?? null;
  const caps = capsPart(snapshot, now);
  const metas = metasPart(input.metasReadAt, now);
  const fees = digest ? [feesPart(digest, built?.feesReadAt ?? null, now)] : [];
  return {
    updatedAt: snapshot?.updatedAt ?? now,
    seq: snapshot?.seq ?? null,
    inputs: { nativeAt: snapshot?.inputs.nativeAt ?? null, hip3At: snapshot?.inputs.hip3At ?? null },
    glance: blockNeedingAll([hip3], () => required(digest).totals, [nativePart(snapshot, now), ...fees]),
    byDex: blockNeedingAll([hip3], () => byDexData(required(digest)), [caps, metas, ...fees]),
    history: notBuilt(HIP3_REASON.HISTORY_NOT_BUILT),
    oracleGap: blockNeedingAll([hip3], () => oracleGapData(required(digest))),
    auction: auctionCurrentBlock({ copy: input.auction, historyEnabled: input.auctionHistoryEnabled, now }),
    halted: block([hip3], () => haltedData(required(digest), (dex) => input.registrations?.createdAt.get(dex.toLowerCase()) ?? null), [
      caps,
      metas,
      ...(digest ? tokenNamesPart(digest, input.tokenNamesReadAt) : []),
      ...createdPart(input.registrations, now, digest?.dexes.filter((entry) => entry.status === 'halted').length ?? 0),
    ]),
    registrations: registrationsBlock(input.registrations, now),
  };
}

/** Whether any block of the overview has data: with none, the route has nothing to say and answers 503. */
export function hasHip3Data(overview: Hip3Overview): boolean {
  return [overview.glance, overview.byDex, overview.oracleGap, overview.halted, overview.registrations, overview.auction].some((entry) => entry.status !== 'unavailable');
}
