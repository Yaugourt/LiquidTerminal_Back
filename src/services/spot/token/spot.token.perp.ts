import { SPOT_BRIDGE_DEPLOYERS, SPOT_PERP_MAX_GAP, SPOT_UNIT_PERP_NAMES } from '../../../constants/spot';
import type { SpotTokenRecord } from '../../../contracts/spot/copies';
import type { SpotTokenPerp } from '../../../contracts/spot/token';
import type { PerpContextsCopy } from '../../../clients/hyperliquid/perp/perp.copy';
import { num } from '../../hip3/hip3-universe.core';
import type { SpotToken, SpotTokenMarket } from '../section/spot.model';

/*
 * The perpetual of a spot token, from the perp poller's copy. Pure. A name says little: a spot token named like a
 * perpetual may be another asset altogether, so the two prices are compared only when they are close.
 */

const UNIT_DEPLOYER = SPOT_BRIDGE_DEPLOYERS.find((deployer) => deployer.name === 'Unit')?.address;

/** The names the token's perpetual could have, the surest first. */
function namesOf(token: SpotToken, record: SpotTokenRecord | undefined): Array<{ name: string; match: 'name' | 'unit' }> {
  const unit = record?.deployer === UNIT_DEPLOYER && token.name.startsWith('U');
  return [
    ...(unit ? [{ name: SPOT_UNIT_PERP_NAMES[token.name] ?? token.name.slice(1), match: 'unit' as const }] : []),
    { name: token.name, match: 'name' as const },
  ];
}

/** The perpetual of a token with both mids and their difference; `perp` null when the venue has none for it. */
export function spotTokenPerp(
  token: SpotToken,
  market: SpotTokenMarket | null,
  record: SpotTokenRecord | undefined,
  spotAt: number,
  copy: PerpContextsCopy & { at: number }
): SpotTokenPerp {
  const [meta, contexts] = copy.contexts;
  const found = namesOf(token, record)
    .map(({ name, match }) => ({ match, index: meta.universe.findIndex((perp) => perp.name === name) }))
    .find(({ index }) => index !== -1);
  if (!found) return { perp: null, maxGap: SPOT_PERP_MAX_GAP };

  const listed = meta.universe[found.index];
  const delisted = listed.isDelisted === true;
  // Contexts come in the order of the universe: with two lengths they cannot be told apart.
  const context = meta.universe.length === contexts.length ? contexts[found.index] : undefined;
  const perpMid = delisted || !context ? null : num(context.midPx);
  const spotPair = market?.usdcPair ?? null;
  const spotMid = spotPair?.midPx ?? null;
  const difference = perpMid !== null && perpMid > 0 && spotMid !== null ? spotMid / perpMid - 1 : null;
  const within = difference !== null && Math.abs(difference) <= SPOT_PERP_MAX_GAP;
  return {
    perp: {
      coin: listed.name,
      match: found.match,
      delisted,
      maxLeverage: num(listed.maxLeverage),
      perpMid,
      perpAt: copy.at,
      spotPair: spotPair?.coin ?? null,
      spotMid,
      spotAt,
      gap: within ? difference : null,
      gapReason: within ? null : delisted ? 'delisted' : spotMid === null ? 'no_spot_price' : difference === null ? 'no_perp_price' : 'above_limit',
    },
    maxGap: SPOT_PERP_MAX_GAP,
  };
}
