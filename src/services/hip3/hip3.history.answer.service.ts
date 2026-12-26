import type { Hip3DexHistory, Hip3History, Hip3HistoryRange } from '../../contracts/hip3/history';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeHip3Figures } from './hip3.answer';
import { Hip3DigestService, type Hip3DigestRead } from './hip3.digest.service';
import { HISTORY_STALE_AFTER_MS, dexHistoryBlock, historyBlock, historyDexInfos, type HistoryCopy, type HistoryDexInfo } from './hip3.history';
import { Hip3HistoryViews } from './hip3.history.service';
import type { KnownDexes } from './hip3.registry';
import { snapshotKnownDexes } from './hip3.registry.snapshot';
import { hip3Enabled, hip3HistoryEnabled } from './hip3.switches';

/** What the route does next. `no_copy`: the view has no value yet (503, try again in seconds); `unavailable`: no snapshot to name the DEX from (503). */
export type Hip3HistoryOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'disabled' } | { kind: 'no_copy' } | { kind: 'unknown_dex' } | { kind: 'unavailable' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis or a view of the scheduler: none calls an upstream, none runs a query. */
export interface Hip3HistoryAnswerDeps {
  views: Pick<Hip3HistoryViews, 'peek'>;
  /** The DEX registry a `:dex` is resolved against; null when there is no market snapshot to build it from. */
  registry: () => Promise<KnownDexes | null>;
  /** The digest of the market snapshot (status and live markets of each DEX); null when there is none. */
  digest: () => Promise<Hip3DigestRead | null>;
  enabled: () => boolean;
  historyEnabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip3HistoryAnswerDeps => ({
  views: Hip3HistoryViews.getInstance(),
  registry: () => snapshotKnownDexes().catch(() => null),
  digest: () => Hip3DigestService.getInstance().get().catch(() => null),
  enabled: hip3Enabled,
  historyEnabled: hip3HistoryEnabled,
  now: () => Date.now(),
});

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answers of `GET /hip3/history?range=` and `GET /hip3/dexs/:dex/history?range=`: the last copy of the range's
 * view (the scheduler computes it while someone watches, a request never does), with the status and live markets of
 * each DEX from the digest. The DEX route is a SLICE of the section's view: it adds no key and no query. The code is
 * resolved against the registry before anything else is touched, so a code the registry does not know never reaches
 * the view, and what is held is at most one answer per range for the section and one per (range, DEX of the registry).
 *
 * An answer is serialized once per copy of the view, per set of DEX statuses and per staleness; its ETag is a hash of
 * the body, so an unchanged poll is a 304.
 */
export class Hip3HistoryAnswerService {
  private static instance: Hip3HistoryAnswerService;

  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: Hip3HistoryAnswerDeps = defaultDeps()) {}

  public static getInstance(): Hip3HistoryAnswerService {
    if (!Hip3HistoryAnswerService.instance) Hip3HistoryAnswerService.instance = new Hip3HistoryAnswerService();
    return Hip3HistoryAnswerService.instance;
  }

  /** The history of the section for a range. */
  public async getSection(range: Hip3HistoryRange): Promise<Hip3HistoryOutcome> {
    if (!this.deps.enabled() || !this.deps.historyEnabled()) return { kind: 'disabled' };
    const [copy, read] = await Promise.all([this.deps.views.peek(range), this.deps.digest()]);
    if (!copy) return { kind: 'no_copy' };
    const digest = read?.built?.digest ?? null;
    const now = this.deps.now();
    const infos = (view: HistoryCopy['view']): HistoryDexInfo[] => historyDexInfos(digest, view);
    const key = this.keyOf(copy, now, infos(copy.view));
    const held = this.held.get(`section|${range}`);
    if (held?.key === key) return { kind: 'ok', answer: held.answer };

    const body: Hip3History = { updatedAt: copy.computedAt, range, history: historyBlock(copy, infos, true, now) };
    const answer = serializeHip3Figures('hip3-history', body);
    this.held.set(`section|${range}`, { key, answer });
    return { kind: 'ok', answer };
  }

  /** The history of one DEX (a code of the registry, case does not matter) for a range. */
  public async getDex(input: string, range: Hip3HistoryRange): Promise<Hip3HistoryOutcome> {
    if (!this.deps.enabled() || !this.deps.historyEnabled()) return { kind: 'disabled' };
    const registry = await this.deps.registry();
    if (!registry) return { kind: 'unavailable' };
    const dex = registry.resolve(input);
    if (dex === null) return { kind: 'unknown_dex' };

    const [copy, read] = await Promise.all([this.deps.views.peek(range), this.deps.digest()]);
    if (!copy) return { kind: 'no_copy' };
    const digest = read?.built?.digest ?? null;
    const now = this.deps.now();
    const infos = (view: HistoryCopy['view']): HistoryDexInfo[] => historyDexInfos(digest, view, registry.codes);
    const all = infos(copy.view);
    const info = all.find((entry) => entry.dex.toLowerCase() === dex.toLowerCase()) ?? { dex, status: null, marketsLive: null };
    const key = this.keyOf(copy, now, all);
    const held = this.held.get(`${dex}|${range}`);
    if (held?.key === key) return { kind: 'ok', answer: held.answer };

    const body: Hip3DexHistory = { updatedAt: copy.computedAt, range, dex, history: dexHistoryBlock(copy, info, infos, true, now) };
    const answer = serializeHip3Figures('hip3-dex-history', body);
    this.held.set(`${dex}|${range}`, { key, answer });
    return { kind: 'ok', answer };
  }

  /**
   * What an answer is made of: the copy, the DEX list with their statuses, and whether the copy is `stale` (the one
   * status that moves with the clock alone). A 10 second bucket would rebuild a 100 KB answer six times a minute for
   * nothing: the staleness bound is exact.
   */
  private keyOf(copy: HistoryCopy, now: number, infos: readonly HistoryDexInfo[]): string {
    const stale = now - copy.computedAt > HISTORY_STALE_AFTER_MS;
    return `${copy.computedAt}|${stale}|${infos.map((info) => `${info.dex}:${info.status}:${info.marketsLive}`).join(',')}`;
  }
}
