import { HIP3_GAP_THRESHOLD_BP, HIP3_STAKE_REQUIRED_HYPE } from '../../constants/hip3';
import type {
  Hip3DexCaps,
  Hip3DexIdentity,
  Hip3DexMarkets,
  Hip3DexOracle,
  Hip3DexPage,
  Hip3DexRibbon,
  Hip3DexRolesView,
  Hip3DexSettings,
  Hip3MarketRow,
} from '../../contracts/hip3/dexs';
import type { Hip3DexDigest } from '../../contracts/hip3/digest';
import type { Hip3CapsPiece } from '../../contracts/hip3/registry';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { MarketRow } from '../../contracts/perps/market-rows';
import type { Block } from '../../contracts/perps/overview';
import { block, blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { gapBp } from './hip3.digest';
import { haltedSinceOf, type EventsCopy } from './hip3.events.view';
import { dexCapOf, registrationsOf, stakeOf, type Hip3DexsInput } from './hip3.dexs';
import type { Hip3MetasView } from './hip3.metas';
import { categoriesPart, capsPart, feesPart, hip3Part, metasPart, partOf, registrationsCountPart, registrationsDatePart, tokenNamesPart } from './hip3.parts';
import { registrationsPerDex } from './hip3.registrations';
import { indexRoles, rolesOfDex, rolesPart } from './hip3.roles';

/*
 * The blocks of `GET /hip3/dexs/:dex`, built from the same digest and reference pieces as the DEXs tab. `dex` has
 * already been resolved against the registry by the service: it is a code the registry knows, in its spelling. Pure:
 * no I/O, no clock but the one given. A DEX the registry lists and the market universe does not (no market of it is
 * known yet) answers every block that needs its markets `unavailable` with `HIP3_DEX_NOT_LISTED`; its roles are
 * still given. A halted DEX is not special: its blocks are built as any other's, with 0 as a fact where it cannot trade.
 */

export interface Hip3DexPageInput extends Hip3DexsInput {
  /** A DEX code of the registry, in its spelling. */
  dex: string;
  /** The `allPerpMetas` view (margin mode, growth mode, fee scale of each market); null without the copy. */
  metas: Hip3MetasView | null;
  /** The last copy of the events view, for the date a halted DEX was first seen halted; null when it has none yet. */
  events: EventsCopy | null;
  /** Whether the events journal is switched on. */
  eventsEnabled: boolean;
}

/** The DEX's digest row, and the input that says whether the digest could give one. */
function digestRowOf(input: Hip3DexPageInput): { row: Hip3DexDigest | null; part: Part } {
  const base = hip3Part(input.snapshot, input.now);
  if (base.status === 'unavailable') return { row: null, part: base };
  const row = input.built?.digest.dexes.find((entry) => entry.dex === input.dex) ?? null;
  return row ? { row, part: base } : { row: null, part: missingPart(HIP3_REASON.DEX_NOT_LISTED) };
}

const emptyIfNull = <T>(value: T | null | undefined, fallback: T): T => value ?? fallback;

function identityBlock(input: Hip3DexPageInput, found: ReturnType<typeof digestRowOf>, perDex: ReturnType<typeof registrationsPerDex> | null): Block<Hip3DexIdentity> {
  const { reference, registrations, metasReadAt, tokenNamesReadAt, snapshot, now } = input;
  return block(
    [found.part],
    () => {
      const row = required(found.row);
      const registered = registrationsOf(registrations, perDex, input.dex);
      const halted = row.status === 'halted' ? haltedSinceOf(input.events, input.eventsEnabled, row.dex) : { haltedSince: null, reason: null };
      return {
        dex: row.dex,
        fullName: row.fullName,
        status: row.status,
        collateral: row.collateral,
        deployer: reference.caps.data?.dexes[row.dex]?.deployer ?? null,
        createdAt: registered?.createdAt ?? null,
        firstRegisteredAt: registered?.firstRegisteredAt ?? null,
        marketsListed: row.markets.listed,
        marketsLive: row.markets.live,
        marketsHalted: row.markets.halted,
        haltedSince: halted.haltedSince,
        haltedSinceReason: halted.reason,
      };
    },
    [metasPart(metasReadAt, now), capsPart(snapshot, now), ...tokenNamesPart(found.row?.collateral ? [found.row.collateral] : [], tokenNamesReadAt), partOf(reference.caps), registrationsDatePart(registrations, now)]
  );
}

function ribbonBlock(input: Hip3DexPageInput, found: ReturnType<typeof digestRowOf>, perDex: ReturnType<typeof registrationsPerDex> | null): Block<Hip3DexRibbon> {
  const { reference, registrations, built, now } = input;
  return block(
    [found.part],
    () => {
      const row = required(found.row);
      const deployer = reference.caps.data?.dexes[row.dex]?.deployer ?? null;
      const stake = stakeOf(reference.registry.data, deployer);
      const entry = perDex?.get(row.dex.toLowerCase());
      return {
        volumeUsd: row.volumeUsd,
        oiUsd: row.oiUsd,
        volumeShare: row.volumeShare,
        oiShare: row.oiShare,
        rank: row.volumeRank === null ? null : { position: row.volumeRank, of: required(built).digest.totals.dexes.active },
        volumeOverOi: row.volumeUsd !== null && row.oiUsd !== null && row.oiUsd > 0 ? row.volumeUsd / row.oiUsd : null,
        feesUsd: row.fees.usd,
        trades: row.fees.trades,
        feesMarkets: row.fees.markets,
        feeRateBp: row.fees.rateBp,
        feesPerTradeUsd: row.fees.usd !== null && row.fees.trades !== null && row.fees.trades > 0 ? row.fees.usd / row.fees.trades : null,
        cap: dexCapOf(reference.limits.data, row.dex, row.oiUsd),
        stake: stake ? { ...stake, requiredHype: HIP3_STAKE_REQUIRED_HYPE } : null,
        netDepositUsd: reference.registry.data?.dexes[row.dex]?.netDepositUsd ?? null,
        registrations: registrations ? emptyIfNull(entry, { registered: 0, failed: 0, last30d: { registered: 0, failed: 0 }, firstAt: null }) : null,
      };
    },
    [
      feesPart(found.row?.fees ?? { usd: null, trades: null, markets: 0, providerVolumeUsd: null, rateBp: null }, found.row?.markets.listed ?? 0, built?.feesReadAt ?? null, now),
      partOf(reference.caps),
      partOf(reference.limits),
      partOf(reference.registry),
      registrationsCountPart(registrations, now),
    ]
  );
}

function capsBlock(input: Hip3DexPageInput, found: ReturnType<typeof digestRowOf>): Block<Hip3DexCaps> {
  const { reference, built, snapshot, now } = input;
  return blockNeedingAll(
    [found.part, capsPart(snapshot, now)],
    () => {
      const row = required(found.row);
      return {
        dex: dexCapOf(reference.limits.data, row.dex, row.oiUsd),
        marketsWithCap: reference.caps.data?.dexes[row.dex]?.marketsWithCap ?? null,
        marketsListed: row.markets.listed,
        marketCaps: required(required(built).details.get(row.dex)?.marketCaps ?? null),
      };
    },
    [partOf(reference.caps), partOf(reference.limits)]
  );
}

/** The listed markets of the DEX, one row each, built from the snapshot's rows and the universe: nothing is worked out a second time. */
export function marketRowsOf(input: Hip3DexPageInput, dex: string): Hip3MarketRow[] {
  const { snapshot, metas, reference } = input;
  const live = new Map<string, MarketRow>();
  for (const row of snapshot?.perps.rows ?? []) if (row.dex === dex) live.set(row.id, row);
  const meta = metas?.dexes.get(dex);
  const multipliers = reference.caps.data?.dexes[dex]?.fundingMultipliers ?? null;
  const rows: Hip3MarketRow[] = [];
  for (const market of snapshot?.universe?.markets ?? []) {
    if (market.dex !== dex) continue;
    const row = live.get(market.coin) ?? null;
    const entry = meta?.markets.get(market.coin) ?? null;
    const halted = market.isHalted;
    const provider = market.reference;
    rows.push({
      id: market.coin,
      name: row?.name ?? (market.coin.startsWith(`${dex}:`) ? market.coin.slice(dex.length + 1) : market.coin),
      status: halted ? 'halted' : row ? 'live' : 'not_read',
      category: halted ? null : (row?.category ?? null),
      volumeUsd: halted ? 0 : (row?.volume24hUsd ?? null),
      oiUsd: halted ? 0 : (row?.oiUsd ?? null),
      capUsd: halted ? null : (row?.capUsd ?? null),
      capUsedPct: halted ? null : (row?.capUsedPct ?? null),
      fundingYr: halted ? null : (row?.fundingYr ?? null),
      gapBp: row ? gapBp(row) : null,
      feesUsd: halted ? 0 : (provider?.fees24hUsd ?? null),
      trades: halted ? 0 : (provider?.trades24h ?? null),
      maxLeverage: row?.maxLeverage ?? market.maxLeverage,
      markPx: halted ? null : (row?.markPx ?? null),
      oraclePx: halted ? null : (row?.oraclePx ?? null),
      marginMode: entry?.marginMode ?? null,
      growth: entry ? entry.growth : null,
      feeScale: entry?.feeScale ?? null,
      feeScaleChangedAt: entry?.feeScaleChangedAt ?? null,
      fundingMultiplier: multipliers?.[market.coin] ?? null,
    });
  }
  const rank = { live: 0, not_read: 1, halted: 2 } as const;
  return rows.sort((a, b) => rank[a.status] - rank[b.status] || (b.oiUsd ?? -1) - (a.oiUsd ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function marketsBlock(input: Hip3DexPageInput, found: ReturnType<typeof digestRowOf>): Block<Hip3DexMarkets> {
  const { reference, metasReadAt, snapshot, built, now } = input;
  return block(
    [found.part],
    () => ({ rows: marketRowsOf(input, required(found.row).dex) }),
    [
      metasPart(metasReadAt, now),
      capsPart(snapshot, now),
      categoriesPart(snapshot, now),
      feesPart(found.row?.fees ?? { usd: null, trades: null, markets: 0, providerVolumeUsd: null, rateBp: null }, found.row?.markets.listed ?? 0, built?.feesReadAt ?? null, now),
      partOf(reference.caps),
    ]
  );
}

function oracleBlock(input: Hip3DexPageInput, found: ReturnType<typeof digestRowOf>): Block<Hip3DexOracle> {
  const { built } = input;
  return block([found.part], () => {
    const row = required(found.row);
    const { markets, compared, staleRows, medianBp, weighted, over, largestOi } = row.gap;
    return { thresholdBp: HIP3_GAP_THRESHOLD_BP, markets, compared, staleRows, medianBp, weighted, over, largestOi, widest: required(built).details.get(row.dex)?.widestGaps ?? [] };
  });
}

/** The distinct funding multipliers of a DEX with the number of markets that carry each, the most frequent first. */
function fundingMultiplierCounts(multipliers: Record<string, number> | null): Array<{ value: number; markets: number }> | null {
  if (multipliers === null) return null;
  const counts = new Map<number, number>();
  for (const value of Object.values(multipliers)) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].map(([value, markets]) => ({ value, markets })).sort((a, b) => b.markets - a.markets || a.value - b.value);
}

function settingsBlock(input: Hip3DexPageInput, found: ReturnType<typeof digestRowOf>): Block<Hip3DexSettings> {
  const { reference, built, metasReadAt, tokenNamesReadAt, now } = input;
  return blockNeedingAll(
    [found.part, metasPart(metasReadAt, now)],
    () => {
      const row = required(found.row);
      const detail = required(built).details.get(row.dex);
      const caps = reference.caps.data?.dexes[row.dex] ?? null;
      const limit = reference.limits.data?.dexes[row.dex] ?? null;
      return {
        collateral: row.collateral,
        growth: row.growth,
        growthFlow: detail?.growthFlow ?? null,
        feeScale: row.feeScale,
        marginModes: detail?.marginModes ?? [],
        fundingMultipliers: fundingMultiplierCounts(caps?.fundingMultipliers ?? null),
        szCapPerPerp: limit?.szCapPerPerp ?? null,
        maxTransferUsd: limit?.maxTransferUsd ?? null,
        marketsWithCap: caps?.marketsWithCap ?? null,
        marketsListed: row.markets.listed,
        netDepositUsd: reference.registry.data?.dexes[row.dex]?.netDepositUsd ?? null,
      };
    },
    [partOf(reference.caps), partOf(reference.limits), partOf(reference.registry), ...tokenNamesPart(found.row?.collateral ? [found.row.collateral] : [], tokenNamesReadAt)]
  );
}

function rolesBlock(input: Hip3DexPageInput): Block<Hip3DexRolesView> {
  const { reference, dex } = input;
  // A DEX the caps piece does not list has no roles to give: that is not "nobody holds a role".
  const part = reference.caps.data && !(dex in reference.caps.data.dexes) ? missingPart(HIP3_REASON.DEX_NOT_LISTED) : rolesPart(reference.caps);
  return blockNeedingAll([part], () => {
    const caps: Hip3CapsPiece = required(reference.caps.data);
    return required(rolesOfDex(caps, indexRoles(caps), dex));
  });
}

/** The page of one DEX. `updatedAt` is the build time, `seq` the id of the market snapshot (null when there was none). */
export function buildHip3DexPage(input: Hip3DexPageInput): Hip3DexPage {
  const found = digestRowOf(input);
  const perDex = input.registrations ? registrationsPerDex(input.registrations) : null;
  return {
    updatedAt: input.now,
    seq: input.snapshot?.seq ?? null,
    identity: identityBlock(input, found, perDex),
    ribbon: ribbonBlock(input, found, perDex),
    caps: capsBlock(input, found),
    markets: marketsBlock(input, found),
    oracle: oracleBlock(input, found),
    settings: settingsBlock(input, found),
    roles: rolesBlock(input),
  };
}

/** Whether any block of the page has data: with none, the route answers 503 rather than a page of empty blocks. */
export function hasDexPageData(page: Hip3DexPage): boolean {
  return [page.identity, page.ribbon, page.caps, page.markets, page.oracle, page.settings, page.roles].some((entry) => entry.status !== 'unavailable');
}
