import { HIP4_MARKET_PAGE_KEPT, HIP4_MARKET_PAGE_MEMO_MS } from '../../constants/hip4';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { Hip4Candles } from './hip4.candles';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { Hip4FillsFeedService } from './hip4.fills-feed.service';
import { buildHip4Candles, buildHip4MarketPage, resolveHip4Market, type Hip4MarketTarget } from './hip4.market-page';
import type { Hip4LastTrades } from './hip4.price';
import type { Hip4MarketRef } from './hip4.registry';
import type { Hip4SettledView } from './hip4.settled';
import { Hip4SettledReader } from './hip4.settled.reader';
import { hip4CandlesEnabled, hip4SettlementsEnabled } from './hip4.switches';

/** Why there is no answer: the market is unknown (404), or what could say so has not been read (503). */
type Hip4MarketMiss = { kind: 'unknown_market' } | { kind: 'unavailable' };
export type Hip4MarketPageOutcome = { kind: 'ok'; answer: SerializedAnswer } | Hip4MarketMiss;
export type Hip4MarketCandlesOutcome = Hip4MarketPageOutcome | { kind: 'unknown_outcome' };

/** What the service leans on. Every one is a copy in RAM or Redis, none calls an upstream; the tests give fakes. */
export interface Hip4MarketPageDeps {
  digest: () => Promise<Hip4DigestRead>;
  results: () => Promise<Hip4SettledView | null>;
  /** The last trades the live fills keep, for the price of each side. */
  trades: Hip4LastTrades;
  candles: Pick<Hip4Candles, 'read'>;
  now: () => number;
  settlementsEnabled: () => boolean;
  candlesEnabled: () => boolean;
}

const defaultDeps = (): Hip4MarketPageDeps => ({
  digest: () => Hip4DigestService.getInstance().get(),
  results: () => Hip4SettledReader.getInstance().get(),
  trades: Hip4FillsFeedService.getInstance(),
  candles: Hip4Candles.getInstance(),
  now: Date.now,
  settlementsEnabled: hip4SettlementsEnabled,
  candlesEnabled: hip4CandlesEnabled,
});

interface Held {
  key: string;
  view: Hip4SettledView | null;
  answer: SerializedAnswer;
}

/** The copies one request reads. */
interface Reading {
  read: Hip4DigestRead;
  view: Hip4SettledView | null;
  enabled: boolean;
}

/**
 * The answers of `GET /hip4/market/:kind/:id` and of its candles. An address is resolved against the market list, then
 * against the results (a settled market is only there). A market is unknown (404) only when both were read; while one
 * of them was not, the answer is "not yet" (503). A page's answer is kept for a few seconds per address asked, at most
 * `HIP4_MARKET_PAGE_KEPT` addresses and only for markets that exist. No upstream call, no query.
 */
export class Hip4MarketPageService {
  private static instance: Hip4MarketPageService;

  /** In the order of the last request, the oldest first. */
  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: Hip4MarketPageDeps = defaultDeps()) {}

  public static getInstance(): Hip4MarketPageService {
    if (!Hip4MarketPageService.instance) Hip4MarketPageService.instance = new Hip4MarketPageService();
    return Hip4MarketPageService.instance;
  }

  /** The page of the market `asked` names. */
  public async page(asked: Hip4MarketRef): Promise<Hip4MarketPageOutcome> {
    const reading = await this.reading();
    const { read, view, enabled } = reading;
    const now = this.deps.now();
    const address = `${asked.kind}:${asked.id}`;
    const key = `${read.key}|${enabled}|${Math.floor(now / HIP4_MARKET_PAGE_MEMO_MS)}`;
    const held = this.held.get(address);
    this.held.delete(address);
    if (held?.key === key && held.view === view) {
      this.held.set(address, held);
      return { kind: 'ok', answer: held.answer };
    }
    const target = resolveHip4Market(read.digest, view, asked);
    if (!target || isUntold(reading.read, target)) return this.miss(reading);
    const input = { copy: read.copy, digest: read.digest, contextsAt: read.contextsAt, view, enabled, trades: this.deps.trades, now };
    const answer = serializeFigures('hip4-market', buildHip4MarketPage(input, asked, target));
    this.held.set(address, { key, view, answer });
    for (const oldest of this.held.keys()) {
      if (this.held.size <= HIP4_MARKET_PAGE_KEPT) break;
      this.held.delete(oldest);
    }
    return { kind: 'ok', answer };
  }

  /** The candles of `outcomeId`, an outcome of the market `asked` names. Asking for them keeps them read. */
  public async candles(asked: Hip4MarketRef, outcomeId: number): Promise<Hip4MarketCandlesOutcome> {
    const reading = await this.reading();
    const target = resolveHip4Market(reading.read.digest, reading.view, asked);
    if (!target || isUntold(reading.read, target)) return this.miss(reading);
    const settled = settledOutcomeOf(reading.read, target, outcomeId);
    if (settled === null) return { kind: 'unknown_outcome' };
    const enabled = this.deps.candlesEnabled();
    const state = enabled ? await this.deps.candles.read(`#${outcomeId * 10}`, !settled) : { copy: null, failed: false };
    const answer = buildHip4Candles({ market: target.ref, asked, outcomeId, state, enabled, settled, now: this.deps.now() });
    return { kind: 'ok', answer: serializeFigures('hip4-market-candles', answer) };
  }

  private async reading(): Promise<Reading> {
    const enabled = this.deps.settlementsEnabled();
    const [read, view] = await Promise.all([this.deps.digest(), enabled ? this.deps.results().catch(() => null) : Promise.resolve(null)]);
    return { read, view, enabled };
  }

  private miss({ read, view, enabled }: Reading): Hip4MarketMiss {
    return !read.copy || (enabled && !view) ? { kind: 'unavailable' } : { kind: 'unknown_market' };
  }
}

/**
 * A question with results and no market list to look in: some of its outcomes may still be open, so it is not said to be
 * settled. An isolated outcome with a result is settled whatever the list says.
 */
function isUntold({ copy }: Hip4DigestRead, target: Hip4MarketTarget): boolean {
  return !copy && target.ref.kind === 'question';
}

/** Whether an outcome of the market has settled; null when it is not an outcome of the market. */
function settledOutcomeOf({ copy, digest }: Hip4DigestRead, target: Hip4MarketTarget, outcomeId: number): boolean | null {
  const hasResult = target.results.some((row) => row.outcomeId === outcomeId);
  const info = target.listed ? digest?.outcomeInfo.get(outcomeId) : undefined;
  if (info && info.kind === target.ref.kind && info.marketId === target.ref.id) {
    const question = target.ref.kind === 'question' ? copy?.questions.find((entry) => entry.id === target.ref.id) : undefined;
    return hasResult || (question?.settledNamed.includes(outcomeId) ?? false);
  }
  return hasResult ? true : null;
}
