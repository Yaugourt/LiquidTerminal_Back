import { HIP3_GAP_THRESHOLD_BP } from '../../constants/hip3';
import type { AuctionCopy } from '../../contracts/hip3/auctions';
import type { Hip3Collateral, Hip3Digest } from '../../contracts/hip3/digest';
import type { Hip3HistoryData } from '../../contracts/hip3/history';
import type { Hip3RegistrationsOverview } from '../../contracts/hip3/registrations';
import type { Hip3ByDex, Hip3Halted, Hip3Overview, Hip3OracleGap } from '../../contracts/hip3/overview';
import { HIP3_REASON } from '../../contracts/hip3/status';
import { block, blockNeedingAll, required, type Part } from '../perps/perps.overview';
import type { Block } from '../../contracts/perps/overview';
import type { PerpsSnapshot } from '../perps/perps.snapshot.service';
import { auctionCurrentBlock } from './hip3.auction';
import { haltedSinceOf, type EventsCopy, type HaltedSince } from './hip3.events.view';
import { historyBlock, historyDexInfos, sparkOf, type HistoryCopy } from './hip3.history';
import type { Hip3DigestBuild } from './hip3.digest';
import { capsPart, feesPart, gate, hip3Part, metasPart, nativePart, registrationsDatePart, tokenNamesPart } from './hip3.parts';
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
  /** The last copy of the 30-day history view (the scheduler computes it, a request never does); null when it has none yet. */
  history: HistoryCopy | null;
  /** Whether the history is switched on: off, the block says so and nothing was asked of the view. */
  historyEnabled: boolean;
  /** The last copy of the events view, for the date each halted DEX was first seen halted; null when it has none yet. */
  events: EventsCopy | null;
  /** Whether the events journal is switched on. */
  eventsEnabled: boolean;
  now: number;
}

const unavailable = <T>(reason: string): Block<T> => ({ status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null });

/** The collaterals of the halted DEX: the only ones the halted block shows. */
const haltedCollaterals = (digest: Hip3Digest): Hip3Collateral[] => digest.dexes.filter((entry) => entry.status === 'halted').flatMap((entry) => (entry.collateral ? [entry.collateral] : []));

/** The registrations digest as an optional input of the halted block: it only gives the creation date of a DEX. */
function createdPart(view: RegistrationsView | null, now: number, halted: number): Part[] {
  return halted === 0 ? [] : [registrationsDatePart(view, now)];
}

/** The `registrations` block: the latest registered markets and the counts, `unavailable` without a digest. */
function registrationsBlock(view: RegistrationsView | null, now: number): Block<Hip3RegistrationsOverview> {
  if (!view) return unavailable(HIP3_REASON.REGISTRATIONS_NO_COPY);
  const health = registrationsHealth(view, now, view.droppedRows > 0);
  return block([gate(health.status, view.readAt, health.reasons, ['liquidterminal'])], () => registrationsOverviewData(view));
}

/** The data of `byDex`: every DEX of the digest, the gap figures left to `oracleGap`, the volume line of the history when it has one. */
function byDexData(digest: Hip3Digest, history: Hip3HistoryData | null): Hip3ByDex {
  return { rows: digest.dexes.map(({ gap: _gap, ...row }) => ({ ...row, spark: sparkOf(history, row.dex) })) };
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
function haltedData(digest: Hip3Digest, createdAt: (dex: string) => number | null, haltedSince: (dex: string) => HaltedSince): Hip3Halted {
  return {
    rows: digest.dexes
      .filter((entry) => entry.status === 'halted')
      .map((entry) => {
        const since = haltedSince(entry.dex);
        return {
          dex: entry.dex,
          fullName: entry.fullName,
          collateral: entry.collateral,
          marketsListed: entry.markets.listed,
          volumeUsd: entry.volumeUsd,
          oiUsd: entry.oiUsd,
          createdAt: createdAt(entry.dex),
          haltedSince: since.haltedSince,
          haltedSinceReason: since.reason,
        };
      }),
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
 * - `history` stands on the last copy of the 30-day view of our own hourly table alone (the table's rows, no upstream),
 *   with the DEX statuses of the digest when there is one; the sparklines of `byDex` are slices of it, so the two never
 *   disagree and no second read exists.
 */
export function buildHip3Overview(input: Hip3OverviewInput): Hip3Overview {
  const { snapshot, built, now } = input;
  const hip3 = hip3Part(snapshot, now);
  const digest = built?.digest ?? null;
  const caps = capsPart(snapshot, now);
  const metas = metasPart(input.metasReadAt, now);
  const fees = digest ? [feesPart(digest.totals.fees, digest.totals.markets.listed, built?.feesReadAt ?? null, now)] : [];
  const history = historyBlock(input.history, (view) => historyDexInfos(digest, view), input.historyEnabled, now);
  return {
    updatedAt: snapshot?.updatedAt ?? now,
    seq: snapshot?.seq ?? null,
    inputs: { nativeAt: snapshot?.inputs.nativeAt ?? null, hip3At: snapshot?.inputs.hip3At ?? null },
    glance: blockNeedingAll([hip3], () => required(digest).totals, [nativePart(snapshot, now), ...fees]),
    byDex: blockNeedingAll([hip3], () => byDexData(required(digest), history.data), [caps, metas, ...fees]),
    history,
    oracleGap: blockNeedingAll([hip3], () => oracleGapData(required(digest))),
    auction: auctionCurrentBlock({ copy: input.auction, historyEnabled: input.auctionHistoryEnabled, now }),
    halted: block([hip3], () => haltedData(required(digest), (dex) => input.registrations?.createdAt.get(dex.toLowerCase()) ?? null, (dex) => haltedSinceOf(input.events, input.eventsEnabled, dex)), [
      caps,
      metas,
      ...(digest ? tokenNamesPart(haltedCollaterals(digest), input.tokenNamesReadAt) : []),
      ...createdPart(input.registrations, now, digest?.dexes.filter((entry) => entry.status === 'halted').length ?? 0),
    ]),
    registrations: registrationsBlock(input.registrations, now),
  };
}

/** Whether any block of the overview has data: with none, the route has nothing to say and answers 503. */
export function hasHip3Data(overview: Hip3Overview): boolean {
  return [overview.glance, overview.byDex, overview.oracleGap, overview.halted, overview.registrations, overview.auction].some((entry) => entry.status !== 'unavailable');
}
