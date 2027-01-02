import { ADDRESSES_KEY, DAY_MS, DAYS_MEMO_MS, DAYS_TIMEOUT_MS, HISTORY_DAYS, OWN_KEY, PAGE_MEMO_MS, REGISTER_AT_KEY, REGISTER_KEY, SPOT_AT_KEY, SPOT_KEY } from '../../constants/validators';
import type { ValidatorsBlock } from '../../contracts/validators/status';
import { ValidatorRegisterDayRepository } from '../../repositories/prisma/validator-register-day.repository';
import { ValidatorStakeDayRepository } from '../../repositories/prisma/validator-stake-day.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { validatorsEnabled } from '../../utils/validators-switches';
import type { SerializedAnswer } from '../perps/perps.markets';
import { knownOf } from './validators.addresses';
import type { Copy } from './validators.blocks';
import { buildFlows } from './validators.flows';
import { dayOf, type RegisterDay, type StakeDay } from './validators.history';
import type { Ranking, ValidatorsInputs } from './validators.inputs';
import { currentList } from './validators.list';
import { buildOverview } from './validators.overview';
import type { Withdrawal } from './validators.queue';
import type { AddressReading, OwnReading } from './validators.reading';
import { readRegister, readSupply, type RegisterRow } from './validators.register';
import { buildSet } from './validators.set';
import { allStakers, allWithdrawals } from './validators.sources';
import { buildStakers } from './validators.stakers';
import { pollerCopy, redisReadings, redisStorage, type CopyStorage, type ReadingStore } from './validators.stores';
import { buildValidator, type AskedAs } from './validators.validator';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface ValidatorsServiceDeps {
  storage: CopyStorage;
  readings: ReadingStore;
  ranking: () => Promise<Copy<Ranking> | null>;
  queueAll: () => Promise<Copy<Withdrawal[]> | null>;
  days: (from: string) => Promise<RegisterDay[]>;
  /** The days before them, written by hand (`scripts/backfill-validator-stakes.ts`). */
  earlierDays: (from: string) => Promise<StakeDay[]>;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): ValidatorsServiceDeps => {
  const repository = new ValidatorRegisterDayRepository();
  const earlier = new ValidatorStakeDayRepository();
  return {
    storage: redisStorage,
    readings: redisReadings,
    ranking: allStakers,
    queueAll: allWithdrawals,
    days: (from) => repository.readDays(from, { timeoutMs: DAYS_TIMEOUT_MS }),
    earlierDays: (from) => earlier.readDays(from, { timeoutMs: DAYS_TIMEOUT_MS }),
    enabled: validatorsEnabled,
    now: Date.now,
  };
};

export type ValidatorOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown' } | { kind: 'unavailable' };

const hasData = (answer: object): boolean => Object.entries(answer).some(([name, block]) => name !== 'page' && (block as ValidatorsBlock<unknown>).data !== null);

/**
 * The answers of `GET /validators/*`, from copies only: the register and the spot contexts their pollers keep, the readings of
 * the loop (`validators.loop.ts`), the stored days, and the two lists over every address that other routes already read.
 * Nothing a visitor does reads Hyperliquid.
 */
export class ValidatorsPagesService {
  private static instance: ValidatorsPagesService;

  private readonly held = new Map<string, { until: number; answer: SerializedAnswer }>();
  private shared: { until: number; value: Promise<ValidatorsInputs> } | null = null;
  private days: { until: number; value: RegisterDay[] | null } = { until: 0, value: null };
  private earlierDays: { until: number; value: StakeDay[] | null } = { until: 0, value: null };

  constructor(private readonly deps: ValidatorsServiceDeps = defaultDeps()) {}

  public static getInstance(): ValidatorsPagesService {
    if (!ValidatorsPagesService.instance) ValidatorsPagesService.instance = new ValidatorsPagesService();
    return ValidatorsPagesService.instance;
  }

  /** Null when the section is off or no block has data (a 503). */
  public overview(): Promise<SerializedAnswer | null> {
    return this.page('overview', async () => buildOverview(await this.inputs()));
  }
  public set(): Promise<SerializedAnswer | null> {
    return this.page('set', async () => buildSet(await this.inputs()));
  }
  public stakers(): Promise<SerializedAnswer | null> {
    return this.page('stakers', async () => {
      const [inputs, ranking] = await Promise.all([this.inputs(), this.safe('the list of all stakers', this.deps.ranking)]);
      return buildStakers({ ...inputs, ranking });
    });
  }
  public flows(): Promise<SerializedAnswer | null> {
    return this.page('flows', async () => buildFlows(await this.inputs()));
  }

  /** `address`: checked by the route; none is the largest validator. One the register does not have costs nothing. */
  public async validator(address: string | undefined): Promise<ValidatorOutcome> {
    if (!this.deps.enabled()) return { kind: 'unavailable' };
    const inputs = await this.inputs();
    const { register } = inputs;
    if (!register) return { kind: 'unavailable' };
    const { byAddress, bySigner, rows } = register.data;
    const found: [RegisterRow | undefined, AskedAs] = address === undefined ? [rows[0], 'default'] : byAddress.has(address) ? [byAddress.get(address), 'validator'] : [bySigner.get(address), 'signer'];
    if (!found[0]) return { kind: 'unknown' };
    return { kind: 'ok', answer: serializeFigures('validators-validator', buildValidator({ ...inputs, register }, found[0], found[1])) };
  }

  /** One answer per page and per 10 seconds. */
  private async page(name: string, build: () => Promise<object>): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const held = this.held.get(name);
    if (held && this.deps.now() < held.until) return held.answer;
    const answer = await build();
    if (!hasData(answer)) return null;
    const serialized = serializeFigures(`validators-${name}`, answer);
    this.held.set(name, { until: this.deps.now() + PAGE_MEMO_MS, answer: serialized });
    return serialized;
  }

  /** The inputs every page shares, loaded once per 10 seconds. */
  private inputs(): Promise<ValidatorsInputs> {
    const now = this.deps.now();
    if (this.shared && now < this.shared.until) return this.shared.value;
    const value = this.load(now);
    this.shared = { until: now + PAGE_MEMO_MS, value };
    return value;
  }

  private async load(now: number): Promise<ValidatorsInputs> {
    const { storage, readings } = this.deps;
    const [register, supply, list, addresses, own, queueAll, days, earlierDays] = await Promise.all([
      this.safe('the register', () => pollerCopy(storage, REGISTER_AT_KEY, REGISTER_KEY, readRegister)),
      this.safe('the supply', () => pollerCopy(storage, SPOT_AT_KEY, SPOT_KEY, readSupply)),
      currentList(storage),
      this.safe('the addresses', () => readings.all<AddressReading>(ADDRESSES_KEY)),
      this.safe('the own stakes', () => readings.all<OwnReading>(OWN_KEY)),
      this.safe('the queue', this.deps.queueAll),
      this.loadDays(now),
      this.loadEarlierDays(now),
    ]);
    return { now, register, supply, known: knownOf(list, addresses ?? new Map(), now), own: own ?? new Map(), days, earlierDays, queueAll, ranking: null };
  }

  /** One statement per 10 minutes; after a failure the days held stay, and the next try waits a minute. */
  private async loadDays(now: number): Promise<RegisterDay[] | null> {
    if (now < this.days.until) return this.days.value;
    const days = await this.safe('the stored days', () => this.deps.days(dayOf(now - HISTORY_DAYS * DAY_MS)));
    this.days = days ? { until: now + (days.length > 0 ? DAYS_MEMO_MS : 60_000), value: days } : { until: now + 60_000, value: this.days.value };
    return this.days.value;
  }

  /** The same for the days written by hand, which change only when somebody runs the script. */
  private async loadEarlierDays(now: number): Promise<StakeDay[] | null> {
    if (now < this.earlierDays.until) return this.earlierDays.value;
    const days = await this.safe('the days written by hand', () => this.deps.earlierDays(dayOf(now - HISTORY_DAYS * DAY_MS)));
    this.earlierDays = { until: now + (days ? DAYS_MEMO_MS : 60_000), value: days ?? this.earlierDays.value };
    return this.earlierDays.value;
  }

  /** An input that cannot be loaded is a missing input, never an error of the page. */
  private async safe<T>(what: string, load: () => Promise<T>): Promise<T | null> {
    try {
      return await load();
    } catch (error) {
      logDeduplicator.warn('Validators section: an input could not be loaded', { what, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }
}
