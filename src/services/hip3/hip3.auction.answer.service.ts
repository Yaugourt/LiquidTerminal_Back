import { createHash } from 'crypto';
import type { AuctionCopy, AuctionsHistorySize, Hip3Auctions } from '../../contracts/hip3/auctions';
import type { RegistrationWindow } from '../../contracts/hip3/registrations';
import type { SerializedAnswer } from '../perps/perps.markets';
import { auctionCurrentBlock, auctionHistoryBlock, auctionRibbonBlock, registrationCausesBlock, registrationsByDexBlock, registrationsByMonthBlock } from './hip3.auction';
import { Hip3AuctionReader } from './hip3.auction.reader';
import type { RegistrationsView } from './hip3.registrations';
import { Hip3RegistrationsReader } from './hip3.registrations.reader';
import { hip3AuctionHistoryEnabled, hip3Enabled } from './hip3.switches';

/** The request, as the route validated it: both are enumerations, so the answers kept are at most 3 x 3. */
export interface AuctionsRequest {
  window: RegistrationWindow;
  history: AuctionsHistorySize;
}

/** What the route does next: send the answer, or say no input has a copy yet (503 with `Retry-After`). */
export type AuctionsOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'no_copy' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis, none calls an upstream. */
export interface Hip3AuctionAnswerDeps {
  auction: () => Promise<AuctionCopy | null>;
  registrations: () => Promise<RegistrationsView | null>;
  historyEnabled: () => boolean;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip3AuctionAnswerDeps => ({
  auction: () => Hip3AuctionReader.getInstance().get().catch(() => null),
  registrations: () => Hip3RegistrationsReader.getInstance().get().catch(() => null),
  historyEnabled: hip3AuctionHistoryEnabled,
  enabled: hip3Enabled,
  now: Date.now,
});

/**
 * A block whose copy ages changes status without any input changing (`ok` to `stale`), and a slot that ends changes
 * its status with the clock: an answer is kept for this long (ms) at most, as the Overview's is.
 */
export const HIP3_AUCTIONS_MEMO_MS = 10_000;

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip3/auctions?window=&history=`: the current auction, the past ones and the registrations by DEX
 * and by cause, from the copies the two loops keep. One serialized answer is kept per (window, history) and rebuilt
 * when an input's read time moves or after 10 seconds; nothing is kept per request beyond those nine combinations.
 *
 * The ETag is a hash of the figures, NOT of `updatedAt`: a poll that finds the same figures gets a 304 whatever the
 * time of the rebuild. The price in `current` is the price at the copy's read, so it does not move between reads.
 */
export class Hip3AuctionAnswerService {
  private static instance: Hip3AuctionAnswerService;

  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: Hip3AuctionAnswerDeps = defaultDeps()) {}

  public static getInstance(): Hip3AuctionAnswerService {
    if (!Hip3AuctionAnswerService.instance) Hip3AuctionAnswerService.instance = new Hip3AuctionAnswerService();
    return Hip3AuctionAnswerService.instance;
  }

  public async get(request: AuctionsRequest): Promise<AuctionsOutcome> {
    if (!this.deps.enabled()) return { kind: 'no_copy' };
    const [copy, registrations] = await Promise.all([this.deps.auction(), this.deps.registrations()]);
    const now = this.deps.now();
    const historyEnabled = this.deps.historyEnabled();
    const answerKey = `${request.window}|${request.history}`;
    const inputKey = [copy?.readAt ?? 'none', copy?.history?.readAt ?? 'none', registrations?.readAt ?? 'none', historyEnabled, Math.floor(now / HIP3_AUCTIONS_MEMO_MS)].join('|');
    const held = this.held.get(answerKey);
    if (held?.key === inputKey) return { kind: 'ok', answer: held.answer };

    const input = { copy, historyEnabled, now };
    const figures = {
      query: { window: request.window, history: request.history },
      ribbon: auctionRibbonBlock(input, registrations, request.history),
      current: auctionCurrentBlock(input),
      history: auctionHistoryBlock(input, request.history),
      byDex: registrationsByDexBlock(registrations, now, request.window),
      causes: registrationCausesBlock(registrations, now, request.window),
      registrationsByMonth: registrationsByMonthBlock(registrations, now),
    };
    if ([figures.ribbon, figures.current, figures.history, figures.byDex, figures.causes].every((entry) => entry.status === 'unavailable')) return { kind: 'no_copy' };

    const body = JSON.stringify(figures satisfies Omit<Hip3Auctions, 'updatedAt'>);
    // The figures are serialized once and hashed; the rebuild time is put in front of them, outside the hash.
    const answer: SerializedAnswer = {
      etag: `W/"hip3-auctions-${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`,
      json: `{"success":true,"data":{"updatedAt":${now},${body.slice(1)}}`,
    };
    this.held.set(answerKey, { key: inputKey, answer });
    return { kind: 'ok', answer };
  }
}
