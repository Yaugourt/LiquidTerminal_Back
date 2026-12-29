import { SPOT_BRIDGED_TRIED_TOKENS } from '../../../constants/spot';
import type { SpotRegistry, SpotTokenRecord } from '../../../contracts/spot/copies';
import type { AuctionInfo } from '../../../types/auction.types';
import type { TokenDetailsSummary } from '../tokenDetails.service';
import { isBridged } from './spot.market-cap';
import type { SpotModel, SpotToken } from './spot.model';

/* The token registry: what a record holds, and how the listed tokens stand in it, for every page. Pure. */

/** `2026-09-19T14:58:07.989116432`: UTC without its `Z`, more decimals than a date parser is bound to take. */
function deployTimeMs(raw: string | null): number | null {
  const at = raw ? Date.parse(`${raw.slice(0, 19)}Z`) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

const numberOrNull = (raw: string | null): number | null => {
  const value = raw === null || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? value : null;
};

/** What never changes of a token, from its `tokenDetails` summary. */
export function spotTokenRecordOf(details: TokenDetailsSummary): SpotTokenRecord {
  return {
    source: 'details',
    deployer: details.deployer?.toLowerCase() ?? null,
    deployedAt: deployTimeMs(details.deployTime),
    deployGas: numberOrNull(details.deployGas),
    maxSupply: numberOrNull(details.maxSupply),
  };
}

/** What the past sale of a token's deploy slot says of it. The list writes HYPE amounts with a minus sign. */
export function spotRecordOfSale(sale: AuctionInfo): SpotTokenRecord {
  const gas = numberOrNull(sale.deployGas);
  return { source: 'sale', deployer: sale.deployer.toLowerCase(), deployedAt: sale.time, deployGas: gas === null ? null : Math.abs(gas), maxSupply: null };
}

/** A token deployed by a bridge deployer; null while its deployer is not known. */
export function bridgedOf(registry: SpotRegistry | null, token: SpotToken): boolean | null {
  const record = registry?.tokens[token.tokenId];
  return record ? isBridged(record) : null;
}

/**
 * Whether the bridged figures can be shown: the details of each of the most traded base tokens were tried at least
 * once. A token Hyperliquid gives no details for has been tried, so this always ends up true.
 */
export function bridgedFiguresReady(model: SpotModel, registry: SpotRegistry): boolean {
  const without = new Set([...registry.withoutDetails, ...(registry.readFailed ?? [])]);
  return model.ranked.slice(0, SPOT_BRIDGED_TRIED_TOKENS).every(({ token }) => registry.tokens[token.tokenId] !== undefined || without.has(token.tokenId));
}

/** A token the registry holds as without details, while it has no pair: once it has one it is waiting to be read. */
export function withoutDetails(model: SpotModel, registry: SpotRegistry): (token: SpotToken) => boolean {
  const asked = new Set(registry.withoutDetails);
  return (token) => !registry.tokens[token.tokenId] && asked.has(token.tokenId) && !model.markets.has(token.index);
}

/** How the listed tokens stand in the registry. */
export function spotRegistryCounts(model: SpotModel, registry: SpotRegistry): { known: number; unread: number; withoutDetails: number } {
  const known = model.tokens.filter((token) => registry.tokens[token.tokenId]).length;
  const without = model.tokens.filter(withoutDetails(model, registry)).length;
  return { known, unread: model.tokens.length - known - without, withoutDetails: without };
}
