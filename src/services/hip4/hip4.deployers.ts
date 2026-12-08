import { HIP4_PROTOCOL } from '../../constants/hip4';
import type { Hip4DelegationCountsRow, Hip4DeployerFeesRow, Hip4DeployerShares, Hip4DeployersDelegations, Hip4DeployersFees, Hip4DeployersGlance, Hip4DeployersShares, Hip4DeployersTable, Hip4DeployerTableRow, Hip4Deployers, Hip4NullBecause, Hip4ShareMeasure } from '../../contracts/hip4/deployers';
import type { Hip4DeployerRow, Hip4FeeScaleSummary, Hip4MarketRow } from '../../contracts/hip4/digest';
import type { Hip4Deployer, Hip4MarketsCopy, Hip4Outcome } from '../../contracts/hip4/markets';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { blockNeedingAll, missingPart, required, unavailableBecause, type Part } from '../perps/perps.overview';
import { delegatedAddressStats, delegationShape, permissionColumns, type DelegationShape } from './hip4.delegations';
import { sumKnown, type Hip4Digest } from './hip4.digest';
import { feeLadderOf } from './hip4.fees';
import { contextsPart, gate, marketsPart, rowsPart, type Hip4BlockInput } from './hip4.parts';
import { hip4DeployerEntries } from './hip4.registry';

/*
 * The blocks of `GET /hip4/deployers`, and the figures of one deployer that the page of a deployer
 * (`hip4.deployer.ts`) shares with them, built from the digest and the market list copy. Every figure is a sum over
 * the digest by deployer, so this tab, the Overview's `byDeployer` and the page of one deployer agree by construction.
 * A market belongs to the deployer the REGISTRY gives its outcomes, never to a fill's `venue`. Pure: no I/O, no clock
 * but the one given. A figure no input can give is null with a reason, a block no input can give is `unavailable`.
 */

/** Everything the blocks say about one deployer, worked out once. */
export interface DeployerFigures {
  /** The registry's spelling, or `protocol`, or a name only markets carry. */
  deployer: string;
  inRegistry: boolean;
  /** The registry entry; null for `protocol` and for a name the registry does not list. */
  entry: Hip4Deployer | null;
  /** The digest's sums over the deployer's open markets. */
  row: Hip4DeployerRow;
  questions: number;
  isolated: number;
  markets: Hip4MarketRow[];
  /** The open outcomes of its markets, the fallback of a question included. */
  outcomes: Hip4Outcome[];
  collateralUsdc: number | null;
  shares: Hip4DeployerShares;
}

/** A part over a total; null when the total is unknown or 0 (a share of nothing is not a number). */
function shareOf(value: number | null, total: number | null): number | null {
  return value !== null && total !== null && total > 0 ? value / total : null;
}

/**
 * The figures of every deployer of the digest, in the order of the tab: the registry's entries in its order, then
 * `protocol`, then any name that markets carry and the registry does not list.
 */
export function deployerFigures(copy: Hip4MarketsCopy, digest: Hip4Digest, contextsRead: boolean): DeployerFigures[] {
  const entries = hip4DeployerEntries(copy.deployers);
  const rows = new Map(digest.byDeployer.map((row) => [row.deployer, row]));
  const names = [...digest.registry, HIP4_PROTOCOL, ...digest.byDeployer.map((row) => row.deployer).filter((name) => name !== HIP4_PROTOCOL && !digest.registry.includes(name))];
  return names.map((deployer) => {
    const row = required(rows.get(deployer) ?? null);
    const markets = digest.markets.filter((market) => market.deployer === deployer);
    const outcomes = copy.outcomes.filter((outcome) => digest.deployerByOutcome.get(outcome.id) === deployer);
    const collateralUsdc = sumKnown(markets.map((market) => market.collateralUsdc), contextsRead);
    return {
      deployer,
      inRegistry: row.inRegistry,
      entry: entries.find((entry) => entry.venue === deployer) ?? null,
      row,
      questions: markets.filter((market) => market.kind === 'question').length,
      isolated: markets.filter((market) => market.kind === 'outcome').length,
      markets,
      outcomes,
      collateralUsdc,
      shares: {
        markets: shareOf(row.marketsOpen, digest.totals.marketsOpen),
        outcomes: shareOf(row.outcomesOpen, digest.totals.outcomesOpen),
        contracts24h: row.shareOfContracts,
        collateralUsdc: shareOf(collateralUsdc, digest.totals.collateralUsdc),
      },
    };
  });
}

/**
 * Why a figure of a deployer is null. A name that is not a registry entry has no address and no delegation, which is a
 * fact about it; a registry entry whose delegations the copy does not hold has them unknown.
 */
export function nullBecauseOf(figures: DeployerFigures): Hip4NullBecause {
  if (!figures.inRegistry) return { address: HIP4_REASON.NOT_A_REGISTRY_ENTRY, delegates: HIP4_REASON.NOT_A_REGISTRY_ENTRY, delegatesAll: HIP4_REASON.NOT_A_REGISTRY_ENTRY };
  if (!figures.entry?.delegations) return { delegates: HIP4_REASON.DELEGATIONS_NOT_IN_COPY, delegatesAll: HIP4_REASON.DELEGATIONS_NOT_IN_COPY };
  return {};
}

/** The delegations of a deployer laid out for the given permission columns, or null when the copy holds none for it (not known, or not a registry entry). */
export function delegationsOf(figures: DeployerFigures, columns: readonly string[]): DelegationShape | null {
  return figures.entry?.delegations ? delegationShape(figures.entry.delegations, columns) : null;
}

/**
 * The amounts of a deployer's fees, all null (the fills are not read yet) with the reason of each. The estimate of what
 * it received says `HIP4_FEE_SCALE_ABSENT` when none of its open outcomes writes a scale: that stays true once the fills
 * are read, where "not built" does not.
 */
export function feeAmountsNull(scale: Hip4FeeScaleSummary | null): { amounts: { feesPaidUsdc: null; deployerEstimateUsdc: null; fillsCounted: null }; nullBecause: Hip4NullBecause } {
  const scaleAbsent = scale !== null && scale.min === null;
  return {
    amounts: { feesPaidUsdc: null, deployerEstimateUsdc: null, fillsCounted: null },
    nullBecause: {
      feesPaidUsdc: HIP4_REASON.FEES_NOT_BUILT,
      deployerEstimateUsdc: scaleAbsent ? HIP4_REASON.FEE_SCALE_ABSENT : HIP4_REASON.FEES_NOT_BUILT,
      fillsCounted: HIP4_REASON.FEES_NOT_BUILT,
    },
  };
}

/**
 * The registry entries' delegations as an input of a block: `unavailable` when no entry's delegations are in the copy
 * (a copy written before this version read them), `partial` when some are, fine when all are (or the registry is empty).
 */
export function delegationsPart(copy: Hip4MarketsCopy | null): Part {
  if (!copy) return missingPart(HIP4_REASON.DELEGATIONS_NOT_IN_COPY);
  const entries = hip4DeployerEntries(copy.deployers);
  const known = entries.filter((entry) => entry.delegations).length;
  if (entries.length > 0 && known === 0) return missingPart(HIP4_REASON.DELEGATIONS_NOT_IN_COPY);
  if (known < entries.length) return gate('partial', copy.readAt, [HIP4_REASON.DELEGATIONS_NOT_IN_COPY], ['hyperliquid']);
  return gate('ok', copy.readAt, [], ['hyperliquid']);
}

function glanceData(copy: Hip4MarketsCopy, digest: Hip4Digest, all: readonly DeployerFigures[]): Hip4DeployersGlance {
  const registry = all.filter((figures) => figures.inRegistry);
  const protocol = all.find((figures) => figures.deployer === HIP4_PROTOCOL);
  const withOpenMarkets = registry.filter((figures) => figures.row.marketsOpen > 0).length;
  return {
    registry: { entries: registry.length, withOpenMarkets, withoutOpenMarkets: registry.length - withOpenMarkets },
    marketsOpen: { total: digest.totals.marketsOpen, byDeployers: digest.totals.marketsOpen - (protocol?.row.marketsOpen ?? 0), byProtocol: protocol?.row.marketsOpen ?? 0 },
    outcomesOpen: { total: digest.totals.outcomesOpen, byProtocol: protocol?.row.outcomesOpen ?? 0 },
    contracts24h: digest.totals.contracts24h,
    collateralUsdc: { value: digest.totals.collateralUsdc, method: 'ours' },
    delegatedAddresses: delegatedAddressStats(hip4DeployerEntries(copy.deployers)),
  };
}

function tableData(copy: Hip4MarketsCopy, all: readonly DeployerFigures[]): Hip4DeployersTable {
  const columns = permissionColumns(hip4DeployerEntries(copy.deployers));
  return {
    rows: all.map((figures): Hip4DeployerTableRow => {
      const counts = delegationsOf(figures, columns);
      return {
        deployer: figures.deployer,
        inRegistry: figures.inRegistry,
        address: figures.entry?.address ?? null,
        marketsOpen: figures.row.marketsOpen,
        outcomesOpen: figures.row.outcomesOpen,
        contracts24h: figures.row.contracts24h,
        shareOfContracts: figures.row.shareOfContracts,
        collateralUsdc: figures.collateralUsdc,
        feeScale: figures.row.feeScale,
        delegates: counts?.distinct ?? null,
        delegatesAll: counts?.holdingAll ?? null,
        nullBecause: nullBecauseOf(figures),
      };
    }),
  };
}

/** One measure split by deployer: each part over the total, the largest part first found in the table's order. */
function measureOf(all: readonly DeployerFigures[], total: number | null, value: (figures: DeployerFigures) => number | null): Hip4ShareMeasure {
  const parts = all.map((figures) => ({ deployer: figures.deployer, value: value(figures), share: shareOf(value(figures), total) }));
  const largest = parts.reduce<{ deployer: string; share: number } | null>((best, part) => (part.share !== null && part.share > (best?.share ?? -1) ? { deployer: part.deployer, share: part.share } : best), null);
  return { total, parts, largest };
}

function sharesData(digest: Hip4Digest, all: readonly DeployerFigures[]): Hip4DeployersShares {
  return {
    markets: measureOf(all, digest.totals.marketsOpen, (figures) => figures.row.marketsOpen),
    outcomes: measureOf(all, digest.totals.outcomesOpen, (figures) => figures.row.outcomesOpen),
    contracts24h: measureOf(all, digest.totals.contracts24h, (figures) => figures.row.contracts24h),
    collateralUsdc: measureOf(all, digest.totals.collateralUsdc, (figures) => figures.collateralUsdc),
  };
}

function delegationsData(copy: Hip4MarketsCopy, all: readonly DeployerFigures[]): Hip4DeployersDelegations {
  const permissions = permissionColumns(hip4DeployerEntries(copy.deployers));
  return {
    permissions,
    rows: all
      .filter((figures) => figures.entry !== null)
      .map((figures): Hip4DelegationCountsRow => {
        const shape = delegationsOf(figures, permissions);
        return {
          deployer: figures.deployer,
          address: required(figures.entry).address,
          holders: shape ? Object.fromEntries(shape.byPermission.map((entry) => [entry.permission, entry.holders.length])) : null,
          distinct: shape?.distinct ?? null,
          holdingAll: shape?.holdingAll ?? null,
        };
      }),
  };
}

function feesData(digest: Hip4Digest, all: readonly DeployerFigures[]): Hip4DeployersFees {
  return {
    ...feeLadderOf(
      digest.markets,
      all.flatMap((figures) => figures.outcomes)
    ),
    rows: all.map((figures): Hip4DeployerFeesRow => {
      const { amounts, nullBecause } = feeAmountsNull(figures.row.feeScale);
      return { deployer: figures.deployer, inRegistry: figures.inRegistry, scale: figures.row.feeScale, ...amounts, nullBecause };
    }),
  };
}

/**
 * The blocks of the Deployers tab for a market list, the digest made from it and the contexts beside it, any of which
 * may be missing.
 *
 * - every block needs the market list: `unavailable` without it. The contexts, the unread rows and the delegations are
 *   optional inputs of the blocks that use them: without them the contracts and the collateral are null, the delegation
 *   figures are null, and the block is `partial` with the reason (`delegations` is nothing without them: `unavailable`);
 * - `fees` gives the scales and says its amounts are not built (`partial`, `HIP4_FEES_NOT_BUILT`); `held` needs the
 *   settlement tracker and is `unavailable` until a later unit builds it.
 */
export function buildHip4Deployers(input: Hip4BlockInput): Hip4Deployers {
  const { copy, digest, contextsAt, now } = input;
  const markets = marketsPart(copy, now);
  const contexts = contextsPart(contextsAt, digest, now);
  const delegations = delegationsPart(copy);
  const rows = rowsPart(copy);
  // Built only once an input exists, and then the digest does too; the figures serve every block of the answer.
  let worked: DeployerFigures[] | null = null;
  const figures = (): DeployerFigures[] => (worked ??= deployerFigures(required(copy), required(digest), contextsAt !== null));
  return {
    asOf: { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null },
    glance: blockNeedingAll([markets], () => glanceData(required(copy), required(digest), figures()), [contexts, delegations, ...rows]),
    table: blockNeedingAll([markets], () => tableData(required(copy), figures()), [contexts, delegations, ...rows]),
    shares: blockNeedingAll([markets], () => sharesData(required(digest), figures()), [contexts, ...rows]),
    delegations: blockNeedingAll([markets, delegations], () => delegationsData(required(copy), figures()), rows),
    fees: blockNeedingAll([markets], () => feesData(required(digest), figures()), [missingPart(HIP4_REASON.FEES_NOT_BUILT), ...rows]),
    held: unavailableBecause(HIP4_REASON.SETTLEMENTS_NOT_BUILT),
  };
}

/** True when at least one block that this unit fills has data: otherwise the route answers 503 and the client asks again. */
export function hasHip4DeployersData(answer: Hip4Deployers): boolean {
  return [answer.glance, answer.table, answer.shares, answer.delegations, answer.fees].some((entry) => entry.status !== 'unavailable');
}
