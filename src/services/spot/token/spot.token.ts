import type { PerpContextsCopy } from '../../../clients/hyperliquid/perp/perp.copy';
import {
  SPOT_BOOK_MAX_AGE_MS,
  SPOT_BOOKS_STALE_AFTER_MS,
  SPOT_FILLS_STALE_AFTER_MS,
  SPOT_LATEST_TRADES_SHOWN,
  SPOT_PERPS_STALE_AFTER_MS,
  SPOT_TOKEN_HOLES_SHOWN,
} from '../../../constants/spot';
import type { Block } from '../../../contracts/perps/overview';
import type { SpotBooksCopy, SpotHolderChecks, SpotRegistry } from '../../../contracts/spot/copies';
import type { SpotTrade } from '../../../contracts/spot/fills';
import { SPOT_REASON } from '../../../contracts/spot/status';
import type { SpotTokenPage, SpotTokenPairs, SpotTokenTrades } from '../../../contracts/spot/token';
import type { AuctionInfo } from '../../../types/auction.types';
import { gate } from '../../hip4/hip4.parts';
import { block, blockNeedingAll, unavailableBecause, type Part } from '../../perps/perps.overview';
import { ageStatus } from '../../perps/perps.reference';
import { spotBookPairs } from '../section/spot.book';
import type { SpotFillsSeen } from '../section/spot.fills-feed.service';
import { spotHolderCandidates } from '../section/spot.holder-check';
import { currentCheck } from '../section/spot.market-cap';
import type { SpotModel } from '../section/spot.model';
import { gap, marketPart } from '../section/spot.parts';
import { withoutDetails } from '../section/spot.registry';
import { spotTokenPerp } from './spot.token.perp';
import { spotSubject, tokenHead, tokenOrigin, tokenPairs, tokenQuoteOf, tokenRecord, tokenSupply, tokenTrades, type SpotDetails, type SpotSubject } from './spot.token.figures';

/*
 * The blocks of `GET /spot/token/:index`: each panel's figures, with what it was made of, how old that is and how far
 * to trust it. Pure: no I/O, no clock but the one given.
 */

/** The copies of one answer, each null when there is none. */
export interface SpotTokenInput {
  model: SpotModel | null;
  registry: SpotRegistry | null;
  holders: SpotHolderChecks | null;
  books: SpotBooksCopy | null;
  sales: AuctionInfo[] | null;
  perp: PerpContextsCopy | null;
  details: SpotDetails | null;
  /** The trades the live fills gave; null while they are switched off. */
  fills: { seen: SpotFillsSeen; latest: (coin: string) => readonly SpotTrade[] } | null;
  holdersEnabled: boolean;
  booksEnabled: boolean;
  now: number;
}

interface Context extends SpotTokenInput {
  model: SpotModel;
  subject: SpotSubject;
  market: Part;
}

function headBlock({ model, subject, registry, holders, holdersEnabled, market, now }: Context): SpotTokenPage['head'] {
  const { token } = subject;
  const data = tokenHead(model, subject, registry, holdersEnabled ? holders?.tokens[token.tokenId] : undefined, now);
  const { reason } = data.marketCap;
  const gaps: Part[] = [];
  if (reason === 'details_unread') gaps.push(gap(model, SPOT_REASON.DETAILS_UNREAD));
  if (reason === 'holders_unread') {
    // A list the section never reads (too little volume) is the rule, not a gap.
    if (!holdersEnabled) gaps.push(gap(model, SPOT_REASON.HOLDERS_OFF));
    else if (!currentCheck(holders?.tokens[token.tokenId], now) && spotHolderCandidates(model, registry, now).some((candidate) => candidate.index === token.index))
      gaps.push(gap(model, SPOT_REASON.HOLDERS_UNREAD));
  }
  return block([market], () => data, gaps);
}

/** The books of the token's pairs as an input: only the pairs whose books are read can miss one. */
function booksParts({ model, subject, books, booksEnabled, now }: Context): Part[] {
  if (!booksEnabled) return [gap(model, SPOT_REASON.BOOKS_OFF)];
  const read = new Set(spotBookPairs(model).map((pair) => pair.coin));
  const wanted = (subject.market?.pairs ?? []).filter((pair) => read.has(pair.coin));
  if (wanted.length === 0) return [];
  const held = wanted.flatMap((pair) => {
    const book = books?.books[pair.coin];
    return book && now - book.readAt <= SPOT_BOOK_MAX_AGE_MS ? [book] : [];
  });
  if (held.length === 0) return [gap(model, SPOT_REASON.BOOKS_NO_COPY)];
  const oldest = Math.min(...held.map((book) => book.readAt));
  const old = now - oldest > SPOT_BOOKS_STALE_AFTER_MS;
  return [
    gate(old ? 'stale' : 'ok', oldest, old ? [SPOT_REASON.BOOKS_STALE] : [], [...new Set(held.map((book) => book.source))]),
    ...(held.length < wanted.length ? [gap(model, SPOT_REASON.BOOKS_UNREAD)] : []),
  ];
}

function pairsBlock(context: Context): Block<SpotTokenPairs> {
  const { model, subject, registry, books, booksEnabled, market, now } = context;
  return block([market], () => tokenPairs(model, subject, registry, booksEnabled ? books : null, now), booksParts(context));
}

/**
 * `stale` when the live fills have been away more than five minutes; `partial` when a hole lies among the trades shown
 * (for a pair with fewer trades than it could show, anywhere since the listening started).
 */
function tradesBlock({ model, subject, fills, now }: Context): Block<SpotTokenTrades> {
  if (!fills) return unavailableBecause(SPOT_REASON.FILLS_OFF);
  const { since, deafSince, holes } = fills.seen;
  if (since === null) return unavailableBecause(SPOT_REASON.FILLS_NO_COPY);
  const rows = tokenTrades(model, subject, fills.latest);
  const down = deafSince !== null && now - deafSince > SPOT_FILLS_STALE_AFTER_MS;
  const holed = rows.some(({ trades }) => {
    const from = trades.length < SPOT_LATEST_TRADES_SHOWN ? since : trades[trades.length - 1].time;
    return holes.some((hole) => hole.toMs === null || hole.toMs > from);
  });
  const reasons = [...(down ? [SPOT_REASON.FILLS_DOWN] : []), ...(holed ? [SPOT_REASON.FILLS_GAPS] : [])];
  const part = gate(down ? 'stale' : holed ? 'partial' : 'ok', deafSince ?? now, reasons, ['hypedexer']);
  return block([part], () => ({
    perPair: SPOT_LATEST_TRADES_SHOWN,
    rows,
    since,
    listening: deafSince === null,
    holes: holes.slice(-SPOT_TOKEN_HOLES_SHOWN).map(({ fromMs, toMs }) => ({ from: fromMs, to: toMs })),
  }));
}

/** The details as an input: missing says whether Hyperliquid gives none or they are not read yet. */
const detailsPart = ({ model, details }: Context, noDetails: boolean): Part =>
  details ? gate('ok', details.readAt, [], ['hyperliquid']) : gap(model, noDetails ? SPOT_REASON.DETAILS_NONE : SPOT_REASON.DETAILS_UNREAD);

function perpBlock({ model, subject, registry, details, perp, market, now }: Context): SpotTokenPage['perp'] {
  const at = perp?.at;
  if (!perp || !at) return unavailableBecause(SPOT_REASON.PERPS_NO_COPY);
  const status = ageStatus(at, now, SPOT_PERPS_STALE_AFTER_MS);
  const part = gate(status, at, status === 'stale' ? [SPOT_REASON.PERPS_STALE] : [], ['hyperliquid']);
  const record = tokenRecord(subject.token, registry, details);
  return blockNeedingAll([market, part], () => spotTokenPerp(subject.token, subject.market, record, model.readAt, { ...perp, at }));
}

/** Every panel of the page of token `index` from the copies of one moment; null without the market or the token. */
export function buildSpotTokenPage(index: number, input: SpotTokenInput): SpotTokenPage | null {
  const { model, registry, details, sales, now } = input;
  const subject = model && spotSubject(model, index);
  if (!model || !subject) return null;
  const context: Context = { ...input, model, subject, market: marketPart(model, now) };
  const { market } = context;
  const record = tokenRecord(subject.token, registry, details);
  const noDetails = registry ? withoutDetails(model, registry)(subject.token) : false;
  return {
    asOf: now,
    head: headBlock(context),
    pairs: pairsBlock(context),
    quoteOf: block([market], () => tokenQuoteOf(subject)),
    trades: tradesBlock(context),
    supply: block([market], () => tokenSupply(subject, details), [detailsPart(context, noDetails)]),
    origin: block([market], () => tokenOrigin(model, subject, record, details, noDetails, sales, now), [detailsPart(context, noDetails)]),
    perp: perpBlock(context),
  };
}
