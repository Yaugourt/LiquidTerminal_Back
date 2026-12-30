import { HYPE_CADENCE_MS, HYPE_COPY_TTL_S, HYPE_FIRST_READ_WAIT_MS, HYPE_KEPT_BY_A_JOB, HYPE_MEMO_MS, HYPE_RETRY_AFTER_MS, hypeCopyKey, type HypeInput } from '../../constants/hype';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { dayOf } from './hype.days';
import type { Copy, HypeInputs } from './hype.inputs';
import { buildHypePage, hasHypeData, type HypePageName } from './hype.pages';
import { listenToFeeds, readUpstream, type InputReader } from './hype.sources';
import { fundHistoryEnabled, fundHistoryFrom, hypeEnabled } from './hype.switches';

/** The inputs each page reads: a page never renews what it does not show. */
const PAGE_INPUTS: Record<HypePageName, HypeInput[]> = {
  overview: ['spot', 'token', 'fund', 'validators', 'candles', 'ledger', 'income', 'holders', 'fundDays', 'fundToday'],
  supply: ['spot', 'token', 'system', 'validators', 'delegations', 'holders', 'fundDays', 'launch'],
  buybacks: ['spot', 'token', 'fund', 'candles', 'income', 'fundDays', 'fundToday'],
  revenue: ['candles', 'ledger', 'income', 'fundDays'],
};

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface HypeServiceDeps {
  load: (input: HypeInput) => Promise<Copy<unknown> | null>;
  save: (input: HypeInput, copy: Copy<unknown>) => Promise<void>;
  read: InputReader;
  enabled: () => boolean;
  /** Is the one-time history fill switched on, and from which day? */
  history: () => { enabled: boolean; from: string };
  now: () => number;
}

const parsed = (raw: string | null): Copy<unknown> | null => {
  if (!raw) return null;
  try {
    const copy = JSON.parse(raw) as Copy<unknown>;
    return typeof copy?.readAt === 'number' ? copy : null;
  } catch {
    return null;
  }
};

const defaultDeps = (): HypeServiceDeps => {
  listenToFeeds();
  return {
    load: async (input) => parsed(await redisService.get(hypeCopyKey(input))),
    save: (input, copy) => redisService.set(hypeCopyKey(input), JSON.stringify(copy), HYPE_COPY_TTL_S),
    read: readUpstream,
    enabled: hypeEnabled,
    history: () => ({ enabled: fundHistoryEnabled(), from: fundHistoryFrom() }),
    now: Date.now,
  };
};

/** Resolves null after `ms` when the promise has not settled; the timer never outlives it. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The answers of `GET /hype/*`. Each input is one copy in Redis with the time it was read; a request that finds a copy older
 * than its cadence starts ONE renewal of it and answers with the copy it has. Only an input with no copy at all is waited
 * for, 8 seconds at most. A failed renewal keeps the copy, tried again after 30 seconds at the soonest, so a source that is
 * down leaves its last figures, dated, and their blocks turn `stale` past three cadences. An answer is reused 10 seconds.
 */
export class HypeService {
  private static instance: HypeService;

  private readonly inFlight = new Map<HypeInput, Promise<Copy<unknown> | null>>();
  private readonly retryAt = new Map<HypeInput, number>();
  private readonly held = new Map<HypePageName, { key: number; answer: SerializedAnswer }>();

  constructor(private readonly deps: HypeServiceDeps = defaultDeps()) {}

  public static getInstance(): HypeService {
    if (!HypeService.instance) HypeService.instance = new HypeService();
    return HypeService.instance;
  }

  /** The serialized answer of a page; null when the section is switched off or no block has data (a 503). */
  public async get(name: HypePageName): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const start = this.deps.now();
    const key = Math.floor(start / HYPE_MEMO_MS);
    const held = this.held.get(name);
    if (held?.key === key) return held.answer;
    const wanted = PAGE_INPUTS[name];
    const copies = await Promise.all(wanted.map((input) => this.copyOf(input, start)));
    const now = this.deps.now();
    const inputs = { now } as HypeInputs;
    const all = inputs as unknown as Record<HypeInput, Copy<unknown> | null>;
    for (const input of Object.keys(HYPE_CADENCE_MS) as HypeInput[]) all[input] = null;
    wanted.forEach((input, i) => {
      all[input] = copies[i];
    });
    const answer = buildHypePage(name, inputs, this.deps.history());
    if (!hasHypeData(answer)) return null;
    const serialized = serializeFigures(`hype-${name}`, answer);
    this.held.set(name, { key, answer: serialized });
    return serialized;
  }

  /**
   * The daily closes for a page of another section (DAT): the copy, the cadence, the one renewal at a time and the pause after
   * a failure are the ones of the pages here, so the two never read the source twice. Switched off, the section renews
   * nothing: the copy is given as it is. With no copy at all the caller waits `waitMs` at most, and the read goes on.
   */
  public dailyCloses(waitMs: number): Promise<Copy<unknown> | null> {
    return this.deps.enabled() ? this.copyOf('candles', this.deps.now(), waitMs) : this.loaded('candles');
  }

  private async loaded(input: HypeInput): Promise<Copy<unknown> | null> {
    try {
      return await this.deps.load(input);
    } catch (error) {
      logDeduplicator.warn('HYPE section: a copy could not be loaded', { input, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /** The copy of an input, renewed in the background when due, waited for (bounded) when there is none. */
  private async copyOf(input: HypeInput, now: number, waitMs = HYPE_FIRST_READ_WAIT_MS): Promise<Copy<unknown> | null> {
    const copy = await this.loaded(input);
    if (HYPE_KEPT_BY_A_JOB.has(input)) return copy;
    // The two inputs about the fund's days speak of "yesterday" and "today": past midnight they are due whatever their age.
    const turned = copy !== null && (input === 'fundDays' || input === 'fundToday') && dayOf(copy.readAt) !== dayOf(now);
    if (copy && !turned && now - copy.readAt < HYPE_CADENCE_MS[input]) return copy;
    if (now < (this.retryAt.get(input) ?? 0)) return copy;
    const renewal = this.renew(input, copy);
    return copy ?? within(renewal, waitMs);
  }

  private renew(input: HypeInput, previous: Copy<unknown> | null): Promise<Copy<unknown> | null> {
    const running = this.inFlight.get(input);
    if (running) return running;
    const run = (async () => {
      try {
        const copy = await this.deps.read(input, previous);
        await this.deps.save(input, copy);
        return copy;
      } catch (error) {
        this.retryAt.set(input, this.deps.now() + HYPE_RETRY_AFTER_MS);
        logDeduplicator.warn('HYPE section: an input could not be read', { input, error: error instanceof Error ? error.message : String(error) });
        return previous;
      } finally {
        this.inFlight.delete(input);
      }
    })();
    this.inFlight.set(input, run);
    return run;
  }
}
