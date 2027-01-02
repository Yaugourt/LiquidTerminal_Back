import { HIP3_STAKE_REQUIRED_HYPE } from '../../constants/hip3';
import type {
  Hip3DexCap,
  Hip3DexRegistry,
  Hip3DexRow,
  Hip3Dexs,
  Hip3DexsAddresses,
  Hip3DexsGrowth,
  Hip3DexsLiveMarkets,
  Hip3DexsRibbon,
  Hip3DexsStake,
  Hip3GrowthFlow,
  Hip3Stake,
} from '../../contracts/hip3/dexs';
import type { Hip3DexDigest } from '../../contracts/hip3/digest';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Hip3LimitsPiece, Hip3Reference, Hip3RegistryPiece } from '../../contracts/hip3/registry';
import type { Block } from '../../contracts/perps/overview';
import { block, blockNeedingAll, required, type Part } from '../perps/perps.overview';
import type { PerpsSnapshot } from '../perps/perps.snapshot.service';
import type { Hip3DigestBuild } from './hip3.digest';
import { capsPart, feesPart, hip3Part, metasPart, partOf, registrationsCountPart, tokenNamesPart } from './hip3.parts';
import { registrationsByMonthBlock } from './hip3.auction';
import { registrationsPerDex, type RegistrationsView } from './hip3.registrations';
import { deployerAddresses, indexRoles, rolesPart, sharedAddresses } from './hip3.roles';

/*
 * The blocks of `GET /hip3/dexs` (the DEXs tab), built from the digest of one market snapshot and the reference pieces
 * (the registry, the caps with their roles, the ceilings). Pure: no I/O, no clock but the one given. Every figure is
 * the digest's or a reference piece's, none is worked out a second time here; a figure no input can give is null and
 * its block says why.
 */

/** What the tab is made from, each input null when there is none. */
export interface Hip3DexsInput {
  snapshot: PerpsSnapshot | null;
  /** The digest of that snapshot; null when it holds no HIP-3 universe. */
  built: Hip3DigestBuild | null;
  /** When the `allPerpMetas` copy was fetched; null when this process holds none. */
  metasReadAt: number | null;
  /** When the spot token table was read; null when there is none. */
  tokenNamesReadAt: number | null;
  reference: Hip3Reference;
  registrations: RegistrationsView | null;
  now: number;
}

/** The cap of a DEX from its ceiling and its open interest: the use and the room are null when the cap is 0 or the open interest unknown. */
export function dexCapOf(limits: Hip3LimitsPiece | null, dex: string, oiUsd: number | null): Hip3DexCap | null {
  const entry = limits?.dexes[dex];
  if (!entry) return null;
  const known = entry.totalOiCapUsd > 0 && oiUsd !== null;
  return { totalUsd: entry.totalOiCapUsd, usedPct: known ? (oiUsd / entry.totalOiCapUsd) * 100 : null, roomUsd: known ? Math.max(0, entry.totalOiCapUsd - oiUsd) : null };
}

/** The stake of a deployer address in the registry piece (the address is compared in lower case); null when the registry holds none for it. */
export function stakeOf(registry: Hip3RegistryPiece | null, address: string | null): Hip3Stake | null {
  if (!registry || address === null) return null;
  const wanted = address.toLowerCase();
  for (const [key, entry] of Object.entries(registry.deployers)) {
    if (key.toLowerCase() === wanted) return { delegatedHype: entry.delegatedHype, pendingWithdrawalHype: entry.pendingWithdrawalHype, nPendingWithdrawals: entry.nPendingWithdrawals, readAt: entry.readAt, stale: entry.stale };
  }
  return null;
}

/** The first successful registration, the creation of the DEX and the counts of one DEX: from the digest, nothing when there is none. */
export function registrationsOf(view: RegistrationsView | null, perDex: ReturnType<typeof registrationsPerDex> | null, dex: string): { createdAt: number | null; firstRegisteredAt: number | null; registered: number; failed: number } | null {
  if (!view || !perDex) return null;
  const entry = perDex.get(dex.toLowerCase());
  return { createdAt: view.createdAt.get(dex.toLowerCase()) ?? null, firstRegisteredAt: entry?.firstAt ?? null, registered: entry?.registered ?? 0, failed: entry?.failed ?? 0 };
}

/** The growth flows of several DEX added up. */
function addFlows(flows: readonly Hip3GrowthFlow[]): Hip3GrowthFlow {
  const total = { growth: { markets: 0, volumeUsd: 0, oiUsd: 0 }, standard: { markets: 0, volumeUsd: 0, oiUsd: 0 }, unlisted: 0 };
  for (const flow of flows) {
    for (const group of ['growth', 'standard'] as const) {
      total[group].markets += flow[group].markets;
      total[group].volumeUsd += flow[group].volumeUsd;
      total[group].oiUsd += flow[group].oiUsd;
    }
    total.unlisted += flow.unlisted;
  }
  const volume = total.growth.volumeUsd + total.standard.volumeUsd;
  const oi = total.growth.oiUsd + total.standard.oiUsd;
  return { ...total, volumeShare: volume > 0 ? total.growth.volumeUsd / volume : null, oiShare: oi > 0 ? total.growth.oiUsd / oi : null };
}

/** The metas, the caps full names and the fees that the registry rows lean on. */
function registryOptionalParts(input: Hip3DexsInput, digest: { totals: { fees: Hip3DexDigest['fees']; markets: { listed: number } } }): Part[] {
  const { snapshot, built, metasReadAt, tokenNamesReadAt, reference, registrations, now } = input;
  return [
    metasPart(metasReadAt, now),
    capsPart(snapshot, now),
    feesPart(digest.totals.fees, digest.totals.markets.listed, built?.feesReadAt ?? null, now),
    ...tokenNamesPart(
      (built?.digest.dexes ?? []).flatMap((entry) => (entry.collateral ? [entry.collateral] : [])),
      tokenNamesReadAt
    ),
    partOf(reference.caps),
    partOf(reference.limits),
    partOf(reference.registry),
    registrationsCountPart(registrations, now),
  ];
}

/** One DEX of the registry table. */
function rowOf(entry: Hip3DexDigest, input: Hip3DexsInput, perDex: ReturnType<typeof registrationsPerDex> | null): Hip3DexRow {
  const { built, reference, registrations } = input;
  const detail = required(built).details.get(entry.dex);
  const caps = reference.caps.data?.dexes[entry.dex] ?? null;
  const registry = reference.registry.data;
  const registered = registrationsOf(registrations, perDex, entry.dex);
  return {
    dex: entry.dex,
    fullName: entry.fullName,
    status: entry.status,
    collateral: entry.collateral,
    markets: entry.markets,
    volumeUsd: entry.volumeUsd,
    oiUsd: entry.oiUsd,
    volumeShare: entry.volumeShare,
    oiShare: entry.oiShare,
    volumeRank: entry.volumeRank,
    oiRank: entry.oiRank,
    growth: entry.growth,
    feeScale: entry.feeScale,
    feesUsd: entry.fees.usd,
    trades: entry.fees.trades,
    cap: dexCapOf(reference.limits.data, entry.dex, entry.oiUsd),
    fullestMarket: detail?.marketCaps?.fullest ?? null,
    marketsOverHalf: detail?.marketCaps?.overHalf ?? null,
    marketsWithCap: caps?.marketsWithCap ?? null,
    deployer: caps?.deployer ?? null,
    feeRecipient: caps?.feeRecipient ?? null,
    oracleUpdater: caps?.oracleUpdater ?? null,
    subDeployers: caps?.subDeployers ?? null,
    stakeHype: stakeOf(registry, caps?.deployer ?? null)?.delegatedHype ?? null,
    netDepositUsd: registry?.dexes[entry.dex]?.netDepositUsd ?? null,
    createdAt: registered?.createdAt ?? null,
    firstRegisteredAt: registered?.firstRegisteredAt ?? null,
    registrations: registered ? { registered: registered.registered, failed: registered.failed } : null,
  };
}

function registryBlock(input: Hip3DexsInput, perDex: ReturnType<typeof registrationsPerDex> | null): Block<Hip3DexRegistry> {
  const { snapshot, built, now } = input;
  const digest = built?.digest ?? null;
  return block(
    [hip3Part(snapshot, now)],
    () => ({ rows: required(digest).dexes.map((entry) => rowOf(entry, input, perDex)) }),
    digest ? registryOptionalParts(input, digest) : []
  );
}

function ribbonBlock(input: Hip3DexsInput): Block<Hip3DexsRibbon> {
  const { snapshot, built, metasReadAt, reference, now } = input;
  const caps = reference.caps.data;
  const registry = reference.registry.data;
  const rolesRead = caps !== null && !reference.caps.reasons.includes(HIP3_REASON.ROLES_NOT_READ);
  return block(
    [hip3Part(snapshot, now)],
    () => {
      const { digest, details } = required(built);
      const flows = digest.dexes.flatMap((entry) => details.get(entry.dex)?.growthFlow ?? []);
      const growthKnown = metasReadAt !== null && flows.length > 0;
      const flow = addFlows(flows);
      const growers = flow.growth.markets + flow.standard.markets;
      const deployers = caps && rolesRead ? deployerAddresses(caps) : null;
      const stakes = deployers ? deployers.flatMap((deployer) => stakeOf(registry, deployer.address) ?? []) : [];
      const limits = reference.limits.data;
      const fullest = limits
        ? digest.dexes
            .flatMap((entry) => {
              const cap = dexCapOf(limits, entry.dex, entry.oiUsd);
              return cap && cap.usedPct !== null ? [{ dex: entry.dex, usedPct: cap.usedPct }] : [];
            })
            .sort((a, b) => b.usedPct - a.usedPct || (a.dex < b.dex ? -1 : 1))
            .slice(0, 2)
        : null;
      return {
        dexes: digest.totals.dexes,
        markets: digest.totals.markets,
        growthShare: growthKnown && growers > 0 ? flow.growth.markets / growers : null,
        deployersDistinct: deployers ? deployers.length : null,
        stakeHype: stakes.length > 0 ? stakes.reduce((sum, stake) => sum + stake.delegatedHype, 0) : null,
        deployersWithStake: deployers && registry ? stakes.length : null,
        fullestCaps: fullest,
      };
    },
    [metasPart(metasReadAt, now), partOf(reference.caps), partOf(reference.limits), partOf(reference.registry)]
  );
}

function growthBlock(input: Hip3DexsInput): Block<Hip3DexsGrowth> {
  const { snapshot, built, metasReadAt, now } = input;
  return blockNeedingAll([hip3Part(snapshot, now), metasPart(metasReadAt, now)], () => {
    const { digest, details } = required(built);
    return {
      total: addFlows(digest.dexes.flatMap((entry) => details.get(entry.dex)?.growthFlow ?? [])),
      rows: digest.dexes.map((entry) => ({ dex: entry.dex, status: entry.status, growth: entry.growth, feeScale: entry.feeScale, flow: details.get(entry.dex)?.growthFlow ?? null })),
    };
  });
}

function addressesBlock(input: Hip3DexsInput): Block<Hip3DexsAddresses> {
  const { reference } = input;
  return blockNeedingAll([rolesPart(reference.caps)], () => sharedAddresses(indexRoles(required(reference.caps.data))));
}

function stakeBlock(input: Hip3DexsInput): Block<Hip3DexsStake> {
  const { reference } = input;
  return blockNeedingAll([rolesPart(reference.caps), partOf(reference.registry)], () => {
    const registry = required(reference.registry.data);
    const rows = deployerAddresses(required(reference.caps.data)).map((deployer) => ({ address: deployer.address, dexes: deployer.dexes, stake: stakeOf(registry, deployer.address) }));
    rows.sort((a, b) => (b.stake?.delegatedHype ?? -1) - (a.stake?.delegatedHype ?? -1) || (a.address < b.address ? -1 : 1));
    return { requiredHype: HIP3_STAKE_REQUIRED_HYPE, rows };
  });
}

/** The live markets of each active DEX: Hyperliquid's HIP-3 contexts alone, as for the Overview's gap figures. */
function liveMarketsBlock(input: Hip3DexsInput): Block<Hip3DexsLiveMarkets> {
  return blockNeedingAll([hip3Part(input.snapshot, input.now)], () => {
    const { digest, details } = required(input.built);
    return { dexes: digest.dexes.filter((entry) => entry.status === 'active').map((entry) => ({ dex: entry.dex, markets: details.get(entry.dex)?.liveMarkets ?? [] })) };
  });
}

/**
 * The figures of the DEXs tab. `updatedAt` is the build time, `seq` the id of the market snapshot it was built from
 * (null when there was none).
 */
export function buildHip3Dexs(input: Hip3DexsInput): Hip3Dexs {
  const perDex = input.registrations ? registrationsPerDex(input.registrations) : null;
  return {
    updatedAt: input.now,
    seq: input.snapshot?.seq ?? null,
    ribbon: ribbonBlock(input),
    registry: registryBlock(input, perDex),
    growth: growthBlock(input),
    addresses: addressesBlock(input),
    stake: stakeBlock(input),
    liveMarkets: liveMarketsBlock(input),
    registrationsByMonth: registrationsByMonthBlock(input.registrations, input.now),
  };
}

/** Whether any block of the tab has data: with none, the route answers 503 rather than a page of empty blocks. */
export function hasDexsData(dexs: Hip3Dexs): boolean {
  return [dexs.ribbon, dexs.registry, dexs.growth, dexs.addresses, dexs.stake].some((entry) => entry.status !== 'unavailable');
}
