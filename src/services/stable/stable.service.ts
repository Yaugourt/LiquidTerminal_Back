import {
  BOOKS_CADENCE, COPY_TTL_S, copyKey, COUNTED_SYMBOLS, DAYS_CADENCE, DETAILS_CADENCE, FLOWS_CADENCE, HOURS_CADENCE, MINTS_CADENCE, OTHER_YIELD_CADENCE, PAGE_MEMO_MS, RESERVE_DAYS_CADENCE, STABLECOINS,
  SUPPLY_CADENCE, SUPPLY_SYMBOLS, YIELD_CADENCE, type Cadence, type CountedSymbol, type StableCopy,
} from '../../constants/stable';
import type { HistoryRange } from '../../contracts/stable/shared';
import { STABLE_REASON, type StableBlock } from '../../contracts/stable/status';
import { StableReserveDayRepository } from '../../repositories/prisma/stable-reserve-day.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { stableEnabled } from '../../utils/stable-switches';
import type { SerializedAnswer } from '../perps/perps.markets';
import { ReadRefusedError, redisStorage, RenewedCopies, type Copy, type CopyStorage } from './stable.copies';
import { flowsComplete, type FlowsCopy } from './stable.flows';
import { noInputs, type CandlesCopy, type DetailsCopy, type InputName, type StableInputs } from './stable.inputs';
import { readSpotList } from './stable.list';
import { buildFlows, buildOverview, buildPeg, buildReserveYieldPage, buildStablecoin, buildSupply } from './stable.pages';
import {
  defaultUpstream, readBooks, readCandlesOf, readDetails, readFlowsCopy, readInterestLedger, readMintsOf, readOtherLedgers, readSupply, type StableUpstream,
} from './stable.sources';
import { readSpotSeries } from './stable.spot';
import type { SupplyCopy } from './stable.supply';
import type { ReserveDay } from './stable.yield';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface StableServiceDeps {
  storage: CopyStorage;
  upstream: StableUpstream;
  reserveDays: () => Promise<ReserveDay[]>;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): StableServiceDeps => {
  const repository = new StableReserveDayRepository();
  return { storage: redisStorage, upstream: defaultUpstream(), reserveDays: () => repository.readDays({ timeoutMs: 3_000 }), enabled: stableEnabled, now: Date.now };
};

export type StablecoinOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'notCounted'; symbol: string; tokenId: string } | { kind: 'unknown' } | { kind: 'unavailable' };

/** The copies the spot poller and the spot balance poller keep in Redis. */
const SPOT_KEY = 'spot:raw_data';
const SPOT_AT_KEY = 'spot:raw_data:updated_at';
const SERIES_KEY = 'spotUSDC:raw_data';

const OVERVIEW: InputName[] = ['list', 'series', 'supply', 'details', 'books', 'flows', 'ledger', 'otherLedgers', 'hip3'];
const SUPPLY: InputName[] = ['list', 'series', 'supply', 'details', 'books', 'mints', 'holders'];
const PEG: InputName[] = ['list', 'supply', 'details', 'books', 'hours', 'days'];
const RESERVE_YIELD: InputName[] = ['series', 'supply', 'ledger', 'otherLedgers', 'reserveDays'];
const USDC_PAGE: InputName[] = ['list', 'series', 'supply', 'ledger', 'hip3'];
const OTHER_PAGE: InputName[] = ['list', 'series', 'supply', 'details', 'books', 'hours', 'days', 'otherLedgers', 'hip3', 'holders'];

/** A block has data, or a first read is under way: the page says so instead of a 503. */
const worthSending = (answer: object): boolean =>
  Object.entries(answer).some(([name, value]) => {
    if (name === 'page' || name === 'identity' || typeof value !== 'object' || value === null) return false;
    const block = value as StableBlock<unknown>;
    return block.data !== null || block.reasons.includes(STABLE_REASON.FLOWS_READING);
  });
const isCounted = (symbol: string): symbol is CountedSymbol => (COUNTED_SYMBOLS as readonly string[]).includes(symbol);

/**
 * The answers of `GET /stablecoins/*`. The list, the spot balances, the holders and the HIP-3 DEXs come from copies other
 * parts of the back keep; the rest are copies of this section, renewed by the request that needs them. No loop: a section
 * nobody opens reads nothing (but two records: the reserve by day, `stable.reserve-day.service.ts`, and the flows by hour,
 * `stable.flow-hourly.ts`).
 */
export class StablecoinsService {
  private static instance: StablecoinsService;

  private readonly copies: RenewedCopies;
  private readonly held = new Map<string, { until: number; answer: SerializedAnswer }>();
  private readonly memo = new Map<InputName, { until: number; value: Promise<unknown> }>();

  constructor(private readonly deps: StableServiceDeps = defaultDeps()) {
    this.copies = new RenewedCopies(deps.storage, deps.now);
  }

  public static getInstance(): StablecoinsService {
    if (!StablecoinsService.instance) StablecoinsService.instance = new StablecoinsService();
    return StablecoinsService.instance;
  }

  /** Null when the section is off or there is nothing to say (a 503). */
  public overview(): Promise<SerializedAnswer | null> {
    return this.page('overview', OVERVIEW, buildOverview);
  }
  public supply(): Promise<SerializedAnswer | null> {
    return this.page('supply', SUPPLY, buildSupply);
  }
  public peg(range: HistoryRange): Promise<SerializedAnswer | null> {
    return this.page(`peg-${range}`, PEG, (inputs) => buildPeg(inputs, range));
  }
  public flows(): Promise<SerializedAnswer | null> {
    return this.page('flows', ['flows'], buildFlows);
  }
  /**
   * The hours of the HyperEVM route, for the hourly record: the pages' own copy, so the two never read a page twice. When it is
   * due it goes on by one page, if `mayRead` says so, asked right before; else it is given as it is.
   */
  public flowHours(mayRead: () => Promise<boolean>): Promise<Copy<FlowsCopy> | null> {
    const { upstream, now } = this.deps;
    const read = async (previous: Copy<FlowsCopy> | null): Promise<FlowsCopy> => {
      if (!(await mayRead())) throw new ReadRefusedError();
      return readFlowsCopy(upstream, previous?.data ?? null, now(), 1);
    };
    return this.copies.get<FlowsCopy>({ key: copyKey('flows'), cadence: FLOWS_CADENCE, ttlS: COPY_TTL_S, read, complete: flowsComplete, refusedMs: 0 });
  }
  public reserveYield(): Promise<SerializedAnswer | null> {
    return this.page('reserve-yield', RESERVE_YIELD, buildReserveYieldPage);
  }

  /** `asked` in any case. A stablecoin that is listed and not counted has no page, but its name can be said. */
  public async stablecoin(asked: string, range: HistoryRange): Promise<StablecoinOutcome> {
    if (!this.deps.enabled()) return { kind: 'unavailable' };
    const known = STABLECOINS.find(({ symbol }) => symbol === asked.toUpperCase());
    if (!known) return { kind: 'unknown' };
    const { symbol, tokenId } = known;
    if (!isCounted(symbol)) return { kind: 'notCounted', symbol, tokenId };
    const answer = await this.page(`stablecoin-${symbol}-${range}`, symbol === 'USDC' ? USDC_PAGE : OTHER_PAGE, (inputs) => buildStablecoin(inputs, symbol, tokenId, range));
    return answer ? { kind: 'ok', answer } : { kind: 'unavailable' };
  }

  /** One answer per page and per 10 seconds. */
  private async page(name: string, names: InputName[], build: (inputs: StableInputs) => object): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const held = this.held.get(name);
    if (held && this.deps.now() < held.until) return held.answer;
    const inputs = noInputs(this.deps.now());
    await Promise.all(names.map(async (input) => Object.assign(inputs, { [input]: await this.input(input) })));
    // After the reads: a figure is never dated later than the answer.
    inputs.now = this.deps.now();
    const answer = build(inputs);
    if (!worthSending(answer)) return null;
    const serialized = serializeFigures(`stable-${name}`, answer);
    this.held.set(name, { until: this.deps.now() + PAGE_MEMO_MS, answer: serialized });
    return serialized;
  }

  /** One input, shared by the pages for 10 seconds: two pages opened together show the same figures. Null when it fails. */
  private input<K extends InputName>(name: K): Promise<StableInputs[K] | null> {
    const now = this.deps.now();
    const held = this.memo.get(name);
    if (held && now < held.until) return held.value as Promise<StableInputs[K] | null>;
    const value = this.read(name).catch((error: unknown) => {
      logDeduplicator.warn('Stablecoins section: an input could not be read', { input: name, error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    this.memo.set(name, { until: now + PAGE_MEMO_MS, value });
    return value as Promise<StableInputs[K] | null>;
  }

  private read(name: InputName): Promise<unknown> {
    const { upstream, now, storage } = this.deps;
    const own = <T>(copy: StableCopy, cadence: Cadence, read: (previous: Copy<T> | null) => Promise<T>, complete?: (data: T) => boolean) => this.copies.get<T>({ key: copyKey(copy), cadence, ttlS: COPY_TTL_S, read, complete });
    const list = async () => {
      const copy = await this.input('list');
      if (!copy) throw new Error('No spot list');
      return copy.data;
    };
    const readers: Record<InputName, () => Promise<unknown>> = {
      list: async () => {
        const [raw, at] = await Promise.all([storage.load(SPOT_KEY), storage.load(SPOT_AT_KEY)]);
        return raw && Number(at) > 0 ? { readAt: Number(at), data: readSpotList(JSON.parse(raw)) } : null;
      },
      series: async () => {
        const raw = await storage.load(SERIES_KEY);
        return raw ? readSpotSeries(JSON.parse(raw)) : null;
      },
      supply: () => own<SupplyCopy>('supply', SUPPLY_CADENCE, (previous) => readSupply(upstream, previous?.data ?? null, now)),
      details: () => own<DetailsCopy>('details', DETAILS_CADENCE, (previous) => readDetails(upstream, previous?.data ?? null, now())),
      books: () => own('books', BOOKS_CADENCE, async () => readBooks(upstream, await list())),
      hours: () => own<CandlesCopy>('hours', HOURS_CADENCE, async (previous) => readCandlesOf(upstream, await list(), '1h', previous?.data ?? null, now())),
      days: () => own<CandlesCopy>('days', DAYS_CADENCE, async (previous) => readCandlesOf(upstream, await list(), '1d', previous?.data ?? null, now())),
      flows: () => own<FlowsCopy>('flows', FLOWS_CADENCE, (previous) => readFlowsCopy(upstream, previous?.data ?? null, now()), flowsComplete),
      ledger: () => own('ledger', YIELD_CADENCE, () => readInterestLedger(upstream)),
      otherLedgers: () => own('otherLedgers', OTHER_YIELD_CADENCE, () => readOtherLedgers(upstream)),
      mints: () => own('mints', MINTS_CADENCE, () => readMintsOf(upstream)),
      hip3: () => upstream.hip3(),
      holders: async () => {
        const copies = await Promise.all(SUPPLY_SYMBOLS.map(async (symbol) => [symbol, await upstream.holders(symbol).catch(() => null)] as const));
        return Object.fromEntries(copies.filter(([, copy]) => copy !== null));
      },
      reserveDays: () => this.days(),
    };
    return readers[name]();
  }

  private lastDays: Copy<ReserveDay[]> | null = null;
  /** The table gets one row a day: read again after 10 minutes; a failed read keeps the last one, with its date. */
  private async days(): Promise<Copy<ReserveDay[]> | null> {
    const readAt = this.deps.now();
    if (this.lastDays && readAt - this.lastDays.readAt < RESERVE_DAYS_CADENCE.everyMs) return this.lastDays;
    try {
      this.lastDays = { readAt, data: await this.deps.reserveDays() };
    } catch (error) {
      logDeduplicator.warn('Stablecoins section: the days of the reserve could not be read', { error: error instanceof Error ? error.message : String(error) });
    }
    return this.lastDays;
  }
}
