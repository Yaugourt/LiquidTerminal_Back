import type { PerpsSource } from '../../../contracts/perps/status';
import type { SpotHolderChecks, SpotRegistry } from '../../../contracts/spot/copies';
import { SPOT_REASON } from '../../../contracts/spot/status';
import type { SpotTokenRow, SpotTokensAnswer } from '../../../contracts/spot/tokens';
import { gate } from '../../hip4/hip4.parts';
import { block, blockNeedingAll, required, type Part } from '../../perps/perps.overview';
import { spotHolderCandidates } from '../section/spot.holder-check';
import { currentCheck } from '../section/spot.market-cap';
import type { SpotModel } from '../section/spot.model';
import { gap, marketPart, registryPart } from '../section/spot.parts';
import { tokenRows, tokensBasis, tokensBridged, tokensDeployers, tokensGlance } from './spot.tokens.figures';

/*
 * The blocks of `GET /spot/tokens`: each panel's figures, with what it was made of, how old that is and how far to
 * trust it. Pure: no I/O, no clock but the one given.
 */

/** The copies of one answer, each null when there is none. */
export interface SpotTokensInput {
  model: SpotModel | null;
  registry: SpotRegistry | null;
  holders: SpotHolderChecks | null;
  holdersEnabled: boolean;
  now: number;
}

/** The holder lists are third-party lists our back keeps. */
const OUR_BACK: PerpsSource[] = ['liquidterminal'];

/**
 * The holder lists as optional inputs: switched off; else our back as a source once a row carries a list, and `partial`
 * while a list the section reads is not there. A token whose list is never read (under the volume floor, say) is the
 * rule, not a gap.
 */
function listsPart({ model, registry, holders, holdersEnabled, now }: SpotTokensInput, rows: SpotTokenRow[]): Part[] {
  if (!model) return [];
  if (!holdersEnabled) return [gap(model, SPOT_REASON.HOLDERS_OFF)];
  const unread = spotHolderCandidates(model, registry, now).some((token) => !currentCheck(holders?.tokens[token.tokenId], now));
  return [
    ...(rows.some((row) => row.holderShare !== null) ? [gate('ok', model.readAt, [], OUR_BACK)] : []),
    ...(unread ? [gap(model, SPOT_REASON.HOLDERS_UNREAD)] : []),
  ];
}

/** Every panel of the Tokens tab from the copies of one moment. */
export function buildSpotTokens(input: SpotTokensInput): SpotTokensAnswer {
  const { model, registry, holders, holdersEnabled, now } = input;
  const market = marketPart(model, now);
  const listed = (): SpotModel => required(model);
  const known = registryPart(model, registry);
  // The registry as the figures use it: null until one listed token is in it.
  const records = known.status === 'unavailable' ? null : registry;
  const rows = model ? tokenRows(model, registry, holdersEnabled ? holders : null, now) : [];
  const lists = listsPart(input, rows);
  const details = model && rows.some((row) => row.deployerReason === 'details_unread') ? [gap(model, SPOT_REASON.DETAILS_UNREAD)] : [];
  return {
    asOf: now,
    glance: block([market], () => tokensGlance(listed(), rows, records, !holdersEnabled), [known, ...lists]),
    tokens: block([market], () => ({ rows }), [...details, ...lists]),
    bridged: blockNeedingAll([market, known], () => tokensBridged(listed(), rows, required(registry)), lists),
    deployers: blockNeedingAll([market, known], () => tokensDeployers(rows)),
    basis: block([market], () => tokensBasis(listed(), rows), [...details, ...lists]),
  };
}

/** False when no panel has anything to show: the route then answers 503. */
export function hasSpotTokensData(answer: SpotTokensAnswer): boolean {
  const { asOf: _asOf, ...blocks } = answer;
  return Object.values(blocks).some((panel) => panel.status !== 'unavailable');
}
