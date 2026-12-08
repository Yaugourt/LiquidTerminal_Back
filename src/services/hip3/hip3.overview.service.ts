import { createHash } from 'crypto';
import { HIP3_HISTORY_OVERVIEW_RANGE } from '../../constants/hip3';
import type { AuctionCopy } from '../../contracts/hip3/auctions';
import type { SerializedAnswer } from '../perps/perps.markets';
import { Hip3AuctionReader } from './hip3.auction.reader';
import { Hip3DigestService, type Hip3DigestRead } from './hip3.digest.service';
import type { EventsCopy } from './hip3.events.view';
import { Hip3EventsViews } from './hip3.events.views';
import type { HistoryCopy } from './hip3.history';
import { Hip3HistoryViews } from './hip3.history.service';
import { buildHip3Overview, hasHip3Data } from './hip3.overview';
import type { RegistrationsView } from './hip3.registrations';
import { Hip3RegistrationsReader } from './hip3.registrations.reader';
import { hip3AuctionHistoryEnabled, hip3Enabled, hip3EventsEnabled, hip3HistoryEnabled } from './hip3.switches';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface Hip3OverviewDeps {
  digest: () => Promise<Hip3DigestRead | null>;
  /** The registrations digest the loop keeps in Redis (read, never the feed); null when there is none. */
  registrations: () => Promise<RegistrationsView | null>;
  /** The deploy auction copy the loop keeps in Redis (read, never Hyperliquid or the data indexer); null when there is none. */
  auction: () => Promise<AuctionCopy | null>;
  auctionHistoryEnabled: () => boolean;
  /** The last copy of the 30-day history view, which marks it as watched (the scheduler computes it, never this call); null when it has none yet. Not called while the history is off. */
  history: () => Promise<HistoryCopy | null>;
  historyEnabled: () => boolean;
  /** The last copy of the events view, which marks it as watched; null when it has none yet. Only asked for while a DEX is halted (the halt date is all the Overview takes from it). */
  events: () => Promise<EventsCopy | null>;
  eventsEnabled: () => boolean;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip3OverviewDeps => ({
  digest: () => Hip3DigestService.getInstance().get(),
  registrations: () => Hip3RegistrationsReader.getInstance().get().catch(() => null),
  auction: () => Hip3AuctionReader.getInstance().get().catch(() => null),
  auctionHistoryEnabled: hip3AuctionHistoryEnabled,
  history: () => Hip3HistoryViews.getInstance().peek(HIP3_HISTORY_OVERVIEW_RANGE).catch(() => null),
  historyEnabled: hip3HistoryEnabled,
  events: () => Hip3EventsViews.getInstance().peek().catch(() => null),
  eventsEnabled: hip3EventsEnabled,
  enabled: hip3Enabled,
  now: Date.now,
});

/**
 * A block whose copy is `stale` after a few minutes changes status without any input changing, so an answer is
 * kept for this long (ms) at most: the statuses are at most this late, and the answer is rebuilt at least that often.
 */
export const HIP3_OVERVIEW_MEMO_MS = 10_000;

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip3/overview`: the digest of the market snapshot as the section's blocks, serialized once
 * per version of its inputs (and per 10 seconds, for the statuses that follow the clock).
 *
 * The ETag is a hash of the figures, blocks and input times, NOT of `updatedAt` and `seq`, which change with every
 * rebuild of the snapshot: a poll that finds the same figures gets a 304 even though the snapshot was rebuilt in
 * between (the Hyperliquid frames that feed it arrive every ~30 s, the page asks every 15 s).
 */
export class Hip3OverviewService {
  private static instance: Hip3OverviewService;

  private held: Held | null = null;

  constructor(private readonly deps: Hip3OverviewDeps = defaultDeps()) {}

  public static getInstance(): Hip3OverviewService {
    if (!Hip3OverviewService.instance) Hip3OverviewService.instance = new Hip3OverviewService();
    return Hip3OverviewService.instance;
  }

  /** The serialized answer; null when the section is switched off, there is no market snapshot, or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const historyOn = this.deps.historyEnabled();
    const [read, registrations, auction, history] = await Promise.all([this.deps.digest(), this.deps.registrations(), this.deps.auction(), historyOn ? this.deps.history() : null]);
    if (!read) return null;
    // The journal is looked at only for the halt date of a halted DEX: with none halted, the Overview does not watch it.
    const eventsOn = this.deps.eventsEnabled();
    const anyHalted = read.built?.digest.dexes.some((entry) => entry.status === 'halted') ?? false;
    const events = eventsOn && anyHalted ? await this.deps.events() : null;
    const now = this.deps.now();
    const auctionHistoryOn = this.deps.auctionHistoryEnabled();
    const historyKey = !historyOn ? 'off' : (history?.computedAt ?? 'none');
    const key = `${read.key}|${registrations?.readAt ?? 'none'}|${auction?.readAt ?? 'none'}|${auction?.history?.readAt ?? 'none'}|${auctionHistoryOn}|${historyKey}|${eventsOn ? (events?.computedAt ?? 'none') : 'off'}|${Math.floor(now / HIP3_OVERVIEW_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;

    const overview = buildHip3Overview({ snapshot: read.snapshot, built: read.built, metasReadAt: read.metasReadAt, tokenNamesReadAt: read.tokenNamesReadAt, registrations, auction, auctionHistoryEnabled: auctionHistoryOn, history, historyEnabled: historyOn, events, eventsEnabled: eventsOn, now });
    if (!hasHip3Data(overview)) return null;
    const { updatedAt, seq, ...figures } = overview;
    // The figures are serialized once and hashed; the two rebuild-dependent numbers are put in front of them.
    const body = JSON.stringify(figures);
    const answer: SerializedAnswer = {
      etag: `W/"hip3-overview-${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`,
      json: `{"success":true,"data":{"updatedAt":${updatedAt},"seq":${seq === null ? 'null' : seq},${body.slice(1)}}`,
    };
    this.held = { key, answer };
    return answer;
  }
}
