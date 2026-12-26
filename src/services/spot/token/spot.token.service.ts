import { readPerpContextsCopy, type PerpContextsCopy } from '../../../clients/hyperliquid/perp/perp.copy';
import { SPOT_ANSWER_MEMO_MS, SPOT_TOKEN_PAGES_KEPT } from '../../../constants/spot';
import type { SpotBooksCopy, SpotHolderChecks, SpotRegistry } from '../../../contracts/spot/copies';
import type { SpotCandleInterval } from '../../../contracts/spot/token';
import type { AuctionInfo } from '../../../types/auction.types';
import { serializeFigures } from '../../../utils/serializeFigures';
import { SingleFlight } from '../../../utils/singleFlight';
import type { WatchedCandles } from '../../candles/watched-candles';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { orNull, SpotAnswer } from '../section/spot.answer';
import { spotBooksReader, spotHolderChecksReader, spotRegistryReader, spotSalesReader } from '../section/spot.copy.reader';
import { SpotFillsFeedService } from '../section/spot.fills-feed.service';
import type { SpotModel } from '../section/spot.model';
import { SpotModelReader } from '../section/spot.model.reader';
import { spotBooksEnabled, spotCandlesEnabled, spotEnabled, spotHolderChecksEnabled } from '../section/spot.switches';
import { TokenDetailsService } from '../tokenDetails.service';
import { buildSpotTokenPage, type SpotTokenInput } from './spot.token';
import { spotCandlesOf } from './spot.token.candles';
import { buildSpotTokenCandles } from './spot.token.candles.answer';
import { spotSubject, type SpotDetails } from './spot.token.figures';

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface SpotTokenDeps {
  model: () => Promise<SpotModel | null>;
  registry: () => Promise<SpotRegistry | null>;
  holders: () => Promise<SpotHolderChecks | null>;
  books: () => Promise<SpotBooksCopy | null>;
  sales: () => Promise<AuctionInfo[] | null>;
  perp: () => Promise<PerpContextsCopy | null>;
  details: (tokenId: string) => Promise<SpotDetails | null>;
  fills: Pick<SpotFillsFeedService, 'isOn' | 'latestTrades' | 'seen' | 'stamp'>;
  candles: (interval: SpotCandleInterval) => Pick<WatchedCandles, 'read'>;
  switches: { section: () => boolean; holderChecks: () => boolean; books: () => boolean; candles: () => boolean };
  now: () => number;
}

/** The perp poller's copy, parsed at most once per answer span for all the tokens asked. */
function perpReader(): () => Promise<PerpContextsCopy | null> {
  let held: { at: number; copy: Promise<PerpContextsCopy | null> } | null = null;
  return () => {
    const now = Date.now();
    if (!held || now - held.at >= SPOT_ANSWER_MEMO_MS) held = { at: now, copy: readPerpContextsCopy().catch(() => null) };
    return held.copy;
  };
}

const defaultDeps = (): SpotTokenDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  registry: () => spotRegistryReader.get(),
  holders: () => spotHolderChecksReader.get(),
  books: () => spotBooksReader.get(),
  sales: () => spotSalesReader.get(),
  perp: perpReader(),
  details: (tokenId) => TokenDetailsService.getInstance().storedSnapshot(tokenId),
  fills: SpotFillsFeedService.getInstance(),
  candles: spotCandlesOf,
  switches: { section: spotEnabled, holderChecks: spotHolderChecksEnabled, books: spotBooksEnabled, candles: spotCandlesEnabled },
  now: Date.now,
});

/** `unavailable`: the market copy is not there, so nothing can be said of the token, not even that it does not exist. */
export type SpotTokenOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown_token' } | { kind: 'unavailable' };
export type SpotCandlesOutcome = SpotTokenOutcome | { kind: 'unknown_pair' };

/**
 * The answers of `GET /spot/token/:index` and of its candles, from the copies the loops and pollers keep. A page's
 * answer is kept a few seconds per token, at most `SPOT_TOKEN_PAGES_KEPT` tokens and only tokens that exist. A request
 * starts no upstream call and no query; asking for candles keeps them read by their own tick.
 */
export class SpotTokenService {
  private static instance: SpotTokenService;

  /** In the order of the last request, the oldest first. */
  private readonly pages = new Map<number, SpotAnswer<SpotTokenInput>>();
  private readonly flight = new SingleFlight();

  constructor(private readonly deps: SpotTokenDeps = defaultDeps()) {}

  public static getInstance(): SpotTokenService {
    if (!SpotTokenService.instance) SpotTokenService.instance = new SpotTokenService();
    return SpotTokenService.instance;
  }

  public async page(index: number): Promise<SpotTokenOutcome> {
    const model = await this.model();
    if (!model) return { kind: 'unavailable' };
    if (!spotSubject(model, index)) {
      this.pages.delete(index);
      return { kind: 'unknown_token' };
    }
    const held = this.pages.get(index) ?? this.answerOf(index);
    this.pages.delete(index);
    this.pages.set(index, held);
    for (const oldest of this.pages.keys()) {
      if (this.pages.size <= SPOT_TOKEN_PAGES_KEPT) break;
      this.pages.delete(oldest);
    }
    const answer = await held.get();
    return answer ? { kind: 'ok', answer } : { kind: 'unavailable' };
  }

  /** The candles of `coin`, a pair the token is the base of. */
  public async candles(index: number, coin: string, interval: SpotCandleInterval): Promise<SpotCandlesOutcome> {
    const model = await this.model();
    if (!model) return { kind: 'unavailable' };
    const subject = spotSubject(model, index);
    if (!subject) return { kind: 'unknown_token' };
    const pair = subject.market?.pairs.find((entry) => entry.coin === coin);
    if (!pair) return { kind: 'unknown_pair' };
    const enabled = this.deps.switches.candles();
    const state = enabled ? await this.deps.candles(interval).read(coin, true) : { copy: null, failed: false };
    const answer = buildSpotTokenCandles({ token: subject.token, pair, interval, state, enabled, now: this.deps.now() });
    return { kind: 'ok', answer: serializeFigures('spot-token-candles', answer) };
  }

  /** The market, one read for the requests of one moment. */
  private model(): Promise<SpotModel | null> {
    return this.flight.run('model', () => orNull(this.deps.model()));
  }

  private answerOf(index: number): SpotAnswer<SpotTokenInput> {
    const { deps } = this;
    return new SpotAnswer<SpotTokenInput>({
      name: 'spot-token',
      now: () => deps.now(),
      enabled: () => deps.switches.section(),
      input: async () => {
        const [model, registry, holders, books, sales, perp] = await Promise.all([
          this.model(),
          orNull(deps.registry()),
          orNull(deps.holders()),
          orNull(deps.books()),
          orNull(deps.sales()),
          orNull(deps.perp()),
        ]);
        const token = model?.tokens.find((entry) => entry.index === index);
        const details = token ? await orNull(deps.details(token.tokenId)) : null;
        const { fills } = deps;
        return {
          model,
          registry,
          holders,
          books,
          sales,
          perp,
          details,
          fills: fills.isOn() ? { seen: fills.seen(), latest: (coin) => fills.latestTrades(coin) } : null,
          holdersEnabled: deps.switches.holderChecks(),
          booksEnabled: deps.switches.books(),
          now: deps.now(),
        };
      },
      copies: (input) => [
        input.model,
        input.registry,
        input.holders,
        input.books,
        input.sales,
        input.perp?.at ?? null,
        input.details?.readAt ?? null,
        input.fills ? deps.fills.stamp() : null,
        input.holdersEnabled,
        input.booksEnabled,
      ],
      build: (input) => buildSpotTokenPage(index, input),
    });
  }
}
