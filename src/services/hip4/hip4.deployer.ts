import { HIP4_DEPLOYER_MARKETS_MAX } from '../../constants/hip4';
import type { Hip4DeployerDelegations, Hip4DeployerFees, Hip4DeployerHead, Hip4DeployerMarkets, Hip4DeployerPage } from '../../contracts/hip4/deployer';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { blockNeedingAll, missingPart, required, unavailableBecause, type Part } from '../perps/perps.overview';
import { delegationShape, permissionColumns } from './hip4.delegations';
import { deployerFigures, delegationsOf, feeAmountsNull, nullBecauseOf, type DeployerFigures } from './hip4.deployers';
import { feeLadderOf } from './hip4.fees';
import { contextsPart, gate, marketsPart, rowsPart, templatesPart, type Hip4BlockInput } from './hip4.parts';
import type { Hip4Digest } from './hip4.digest';
import { hip4LeadOutcomes, hip4Price, type Hip4LastTrades } from './hip4.price';
import { mostBy } from './hip4.rows';

/*
 * The blocks of `GET /hip4/deployers/:venue`: the page of one deployer, a slice of the same digest the Deployers tab is
 * made of, so the page and the tab agree by construction and the page loads no market of another deployer. Pure: no I/O,
 * no clock but the one given.
 */

function headData(figures: DeployerFigures): Hip4DeployerHead {
  const counts = figures.entry ? delegationsOf(figures, permissionColumns([figures.entry])) : null;
  return {
    deployer: figures.deployer,
    inRegistry: figures.inRegistry,
    address: figures.entry?.address ?? null,
    marketsOpen: figures.row.marketsOpen,
    outcomesOpen: figures.row.outcomesOpen,
    contracts24h: figures.row.contracts24h,
    shareOfContracts: figures.row.shareOfContracts,
    questions: figures.questions,
    isolated: figures.isolated,
    collateralUsdc: figures.collateralUsdc,
    shares: figures.shares,
    feeScale: figures.row.feeScale,
    delegates: counts?.distinct ?? null,
    delegatesAll: counts?.holdingAll ?? null,
    nullBecause: nullBecauseOf(figures),
  };
}

function marketsData(figures: DeployerFigures, readAt: number, digest: Hip4Digest, trades: Hip4LastTrades): Hip4DeployerMarkets {
  const leads = hip4LeadOutcomes(digest.outcomeInfo);
  const rows = mostBy(figures.markets, (row) => row.contracts24h, readAt, HIP4_DEPLOYER_MARKETS_MAX);
  return { total: figures.markets.length, bound: HIP4_DEPLOYER_MARKETS_MAX, rows: rows.map((row) => ({ ...row, price: hip4Price(required(leads.get(`${row.kind}:${row.id}`) ?? null), trades) })) };
}

function delegationsData(figures: DeployerFigures): Hip4DeployerDelegations {
  const shape = delegationShape(required(figures.entry?.delegations ?? null), permissionColumns([required(figures.entry)]));
  return { permissions: shape.permissions, addresses: shape.addresses, byPermission: shape.byPermission };
}

function feesData(figures: DeployerFigures): Hip4DeployerFees {
  const { amounts, nullBecause } = feeAmountsNull(figures.row.feeScale);
  return { ...feeLadderOf(figures.markets, figures.outcomes), scale: figures.row.feeScale, ...amounts, nullBecause };
}

/**
 * The page of one deployer, `deployer` being a name the registry has already resolved (its spelling, or `protocol`),
 * for a market list, the digest made from it and the contexts beside it, any of which may be missing.
 *
 * - every block needs the market list: `unavailable` without it. A registry entry with no open market is a complete
 *   page of real zeros (an empty `markets` list, `total: 0`); the contexts, the unread rows, the template registry (the
 *   titles) and the entry's delegations are optional inputs: without them the figures are null, the block is `partial`;
 * - every market row carries the price of its lead outcome, the last trade `trades` holds, or the reason there is none;
 * - `delegations` of `protocol`, or of a name only markets carry, is `unavailable` with `HIP4_NOT_A_REGISTRY_ENTRY`;
 * - `fees` gives the scales and says its amounts are not built (`partial`, `HIP4_FEES_NOT_BUILT`); `settlements`
 *   needs the settlement tracker and is `unavailable` until a later unit builds it.
 */
export function buildHip4DeployerPage(input: Hip4BlockInput, deployer: string, trades: Hip4LastTrades): Hip4DeployerPage {
  const { copy, digest, contextsAt, now } = input;
  const mine: DeployerFigures | null = copy && digest ? required(deployerFigures(copy, digest, contextsAt !== null).find((figures) => figures.deployer === deployer) ?? null) : null;
  const markets = marketsPart(copy, now);
  const contexts = contextsPart(contextsAt, digest, now);
  const rows = rowsPart(copy);
  const entry: Part[] = mine?.entry && copy ? [mine.entry.delegations ? gate('ok', copy.readAt, [], ['hyperliquid']) : missingPart(HIP4_REASON.DELEGATIONS_NOT_IN_COPY)] : [];
  return {
    deployer,
    asOf: { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null },
    head: blockNeedingAll([markets], () => headData(required(mine)), [contexts, ...entry, ...rows]),
    markets: blockNeedingAll([markets], () => marketsData(required(mine), required(copy).readAt, required(digest), trades), [contexts, ...rows, ...templatesPart(copy, now)]),
    delegations: mine && !mine.entry ? unavailableBecause(HIP4_REASON.NOT_A_REGISTRY_ENTRY) : blockNeedingAll([markets, ...entry], () => delegationsData(required(mine)), rows),
    fees: blockNeedingAll([markets], () => feesData(required(mine)), [missingPart(HIP4_REASON.FEES_NOT_BUILT), ...rows]),
    settlements: unavailableBecause(HIP4_REASON.SETTLEMENTS_NOT_BUILT),
  };
}
