import {
  SPOT_BRIDGE_DEPLOYERS,
  SPOT_HOLDER_LIST_MIN_VOLUME_USD,
  SPOT_HOLDER_LISTS_MAX,
  SPOT_NEW_TOKEN_DAYS,
  SPOT_ONE_HOLDER_SHARE,
  SPOT_RESERVE_SUPPLY_GAP,
  SPOT_TOP_DEPLOYERS,
} from '../../../constants/spot';
import type { SpotHolderCheck, SpotHolderChecks, SpotRegistry, SpotTokenRecord } from '../../../contracts/spot/copies';
import { SPOT_CAP_REASONS } from '../../../contracts/spot/overview';
import type {
  SpotTokenRow,
  SpotTokensBasis,
  SpotTokensBridged,
  SpotTokensDeployers,
  SpotTokensGlance,
  SpotSupplyBasis,
} from '../../../contracts/spot/tokens';
import { currentCheck, isPlaceholder, newTokenAgeDays, spotMarketCap, spotSystemAddress } from '../section/spot.market-cap';
import { isTraded, marketVolume, shareOf, type SpotModel, type SpotToken, type SpotTokenMarket } from '../section/spot.model';
import { bridgedFiguresReady, bridgedOf, spotRegistryCounts, withoutDetails } from '../section/spot.registry';

/*
 * The figures of the Spot Tokens tab made from the market model, the token registry and the holder checks: one row per
 * token, and the panels counted from those rows. Pure: no I/O, no clock but the one given.
 */

const sum = <T>(list: T[], of: (item: T) => number): number => list.reduce((total, item) => total + of(item), 0);

const BRIDGE_NAMES: ReadonlyMap<string, string> = new Map(SPOT_BRIDGE_DEPLOYERS.map((deployer) => [deployer.address, deployer.name]));

/** How many pairs each token is in, and is the base of. */
function pairCounts(model: SpotModel): Map<number, { pairs: number; basePairs: number }> {
  const counts = new Map(model.tokens.map((token) => [token.index, { pairs: 0, basePairs: 0 }]));
  for (const pair of model.pairs) {
    const base = counts.get(pair.base.index) as { pairs: number; basePairs: number };
    base.pairs += 1;
    base.basePairs += 1;
    (counts.get(pair.quote.index) as { pairs: number }).pairs += 1;
  }
  return counts;
}

type MarketFigures = Pick<SpotTokenRow, 'volume24h' | 'volumeReason' | 'price' | 'priceReason' | 'supply' | 'supplyReason'>;

/** The figures the market reading gives to a base token; for any other token, why there is none. Also the page of one token. */
export function marketFigures(token: SpotToken, market: SpotTokenMarket | null, pairs: number): MarketFigures {
  if (!market) {
    const reason = pairs === 0 ? 'no_pair' : 'quote_only';
    return { volume24h: null, volumeReason: reason, price: null, priceReason: reason, supply: null, supplyReason: reason };
  }
  const volume24h = marketVolume(market);
  const known = market.pairs.some((pair) => pair.volumeQuote !== null);
  const usdc = market.usdcPair;
  const price = usdc?.midPx ?? null;
  const circulating = (usdc ?? market.pairs[0]).circulating;
  const placeholder = isPlaceholder(circulating, token.weiDecimals);
  return {
    volume24h,
    volumeReason: volume24h !== null ? null : known ? 'unpriced_quote' : 'no_context',
    price,
    priceReason: price !== null ? null : !usdc ? 'no_usdc_pair' : usdc.volumeQuote === null ? 'no_context' : 'no_mid',
    supply: placeholder ? null : circulating,
    supplyReason: placeholder ? 'placeholder_supply' : circulating === null ? 'no_context' : null,
  };
}

type HolderFacts = Pick<SpotTokenRow, 'holderAddress' | 'holderShare' | 'holderIsSystem' | 'heldOutside' | 'systemHeld' | 'holderListAt'>;

function holderFacts(token: SpotToken, check: SpotHolderCheck | null): HolderFacts {
  return {
    holderAddress: check?.largestHolder ?? null,
    holderShare: check?.largestShare ?? null,
    holderIsSystem: check?.largestHolder ? check.largestHolder === spotSystemAddress(token.index) : null,
    heldOutside: check?.heldOutside ?? null,
    systemHeld: check?.systemBalance ?? null,
    holderListAt: check?.listAt ?? null,
  };
}

function deployFacts(record: SpotTokenRecord | undefined, asked: boolean): Pick<SpotTokenRow, 'deployer' | 'deployedAt' | 'deployerReason'> {
  if (!record) return { deployer: null, deployedAt: null, deployerReason: asked ? 'no_details' : 'details_unread' };
  return { deployer: record.deployer, deployedAt: record.deployedAt, deployerReason: record.deployer ? null : 'no_deployer' };
}

/** One row per listed token, the most traded first, then those without a volume by index. */
export function tokenRows(model: SpotModel, registry: SpotRegistry | null, holders: SpotHolderChecks | null, now: number): SpotTokenRow[] {
  const counts = pairCounts(model);
  const noDetails = registry ? withoutDetails(model, registry) : () => false;
  const rows = model.tokens.map((token) => {
    const { pairs, basePairs } = counts.get(token.index) as { pairs: number; basePairs: number };
    const market = model.markets.get(token.index) ?? null;
    const record = registry?.tokens[token.tokenId];
    const check = currentCheck(holders?.tokens[token.tokenId], now);
    const cap = spotMarketCap(token, market, record, check ?? undefined, now);
    return {
      index: token.index,
      tokenId: token.tokenId,
      name: token.name,
      fullName: token.fullName,
      pairs,
      basePairs,
      ...marketFigures(token, market, pairs),
      marketCap: cap.usd,
      capReason: cap.reason,
      ageDays: record ? newTokenAgeDays(record, now) : null,
      bridged: bridgedOf(registry, token),
      ...deployFacts(record, noDetails(token)),
      ...holderFacts(token, check),
    };
  });
  return rows.sort((a, b) => (b.volume24h ?? -1) - (a.volume24h ?? -1) || a.index - b.index);
}

const volumeOf = (rows: SpotTokenRow[]): number => sum(rows, (row) => row.volume24h ?? 0);

/** The base tokens of a list of rows. */
const baseOf = (rows: SpotTokenRow[]): SpotTokenRow[] => rows.filter((row) => row.basePairs > 0);

/** The tokens of each deployer. */
function byDeployer(rows: SpotTokenRow[]): Map<string, SpotTokenRow[]> {
  const groups = new Map<string, SpotTokenRow[]>();
  for (const row of rows) {
    if (!row.deployer) continue;
    const group = groups.get(row.deployer);
    if (group) group.push(row);
    else groups.set(row.deployer, [row]);
  }
  return groups;
}

function holderLists(rows: SpotTokenRow[]): NonNullable<SpotTokensGlance['holderLists']> {
  const read = rows.filter((row) => row.holderShare !== null);
  const times = read.map((row) => row.holderListAt as number);
  return {
    read: read.length,
    overHalf: read.filter((row) => (row.holderShare as number) > SPOT_ONE_HOLDER_SHARE).length,
    oldestAt: times.length ? Math.min(...times) : null,
    newestAt: times.length ? Math.max(...times) : null,
  };
}

/** `registry` is null while no listed token's details are read, `listsOff` while the holder checks are switched off. */
export function tokensGlance(model: SpotModel, rows: SpotTokenRow[], registry: SpotRegistry | null, listsOff: boolean): SpotTokensGlance {
  const bridged = rows.filter((row) => row.bridged);
  const deployers = [...byDeployer(rows).values()];
  const counts = registry ? spotRegistryCounts(model, registry) : null;
  return {
    tokens: { total: rows.length, withPair: rows.filter((row) => row.pairs > 0).length },
    base: { total: model.markets.size, traded: model.ranked.filter((market) => market.pairs.some(isTraded)).length },
    holderLists: listsOff ? null : holderLists(rows),
    bridged: registry && { tokens: bridged.length, baseTokens: baseOf(bridged).length, knownDeployers: SPOT_BRIDGE_DEPLOYERS.length },
    deployers: counts && {
      addresses: deployers.length,
      oneToken: deployers.filter((tokens) => tokens.length === 1).length,
      tokens: sum(deployers, (tokens) => tokens.length),
      withoutDetails: counts.withoutDetails,
      unread: counts.unread,
    },
  };
}

export function tokensBridged(model: SpotModel, rows: SpotTokenRow[], registry: SpotRegistry): SpotTokensBridged {
  const bridged = rows.filter((row) => row.bridged);
  const shares = bridged.flatMap((row) => (row.holderShare === null ? [] : [row.holderShare]));
  const groups = byDeployer(bridged);
  const volume24h = volumeOf(bridged);
  return {
    figuresReady: bridgedFiguresReady(model, registry),
    volume24h,
    share: shareOf(volume24h, model.volumeUsd),
    holderShare: shares.length ? { lists: shares.length, min: Math.min(...shares), max: Math.max(...shares) } : null,
    deployers: SPOT_BRIDGE_DEPLOYERS.flatMap(({ address, name }) => {
      const tokens = groups.get(address);
      return tokens ? [{ address, name, tokens: tokens.length, baseTokens: baseOf(tokens).length }] : [];
    }).sort((a, b) => b.baseTokens - a.baseTokens || b.tokens - a.tokens),
  };
}

export function tokensDeployers(rows: SpotTokenRow[]): SpotTokensDeployers {
  const groups = [...byDeployer(rows)].map(([address, tokens]) => {
    const launches = tokens.flatMap((row) => (row.deployedAt === null ? [] : [row.deployedAt]));
    return {
      address,
      name: BRIDGE_NAMES.get(address) ?? null,
      tokens: tokens.length,
      baseTokens: baseOf(tokens).length,
      volume24h: volumeOf(tokens),
      lastLaunchAt: launches.length ? Math.max(...launches) : null,
    };
  });
  const top = groups.sort((a, b) => b.tokens - a.tokens || b.volume24h - a.volume24h || a.address.localeCompare(b.address)).slice(0, SPOT_TOP_DEPLOYERS);
  return { rows: top, topShare: shareOf(sum(top, (row) => row.tokens), sum(groups, (row) => row.tokens)) };
}

const BASES: SpotSupplyBasis[] = ['verified', ...SPOT_CAP_REASONS];

export function tokensBasis(model: SpotModel, rows: SpotTokenRow[]): SpotTokensBasis {
  const base = baseOf(rows);
  return {
    rules: {
      holderListMinVolumeUsd: SPOT_HOLDER_LIST_MIN_VOLUME_USD,
      holderLists: SPOT_HOLDER_LISTS_MAX,
      oneHolderShare: SPOT_ONE_HOLDER_SHARE,
      reserveSupplyGap: SPOT_RESERVE_SUPPLY_GAP,
      newTokenDays: SPOT_NEW_TOKEN_DAYS,
    },
    rows: BASES.flatMap((basis) => {
      const tokens = base.filter((row) => (row.capReason ?? 'verified') === basis);
      if (tokens.length === 0) return [];
      const volume24h = volumeOf(tokens);
      return [{ basis, tokens: tokens.length, volume24h, share: shareOf(volume24h, model.volumeUsd) }];
    }),
  };
}
