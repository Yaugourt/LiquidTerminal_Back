import {
  DAY_MS, HISTORY_DAYS, QUEUE_HISTORY_EVERY_MS, QUEUE_HISTORY_RETRY_MS, QUEUE_HISTORY_STALE_MS,
} from '../../constants/validators';
import type { ValidatorsQueueHistory, ValidatorsQueueHistoryData } from '../../contracts/validators/queue-history';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import { readValidatorQueueDays, type ValidatorQueueDayRow } from '../../repositories/prisma/daily-records.repository';
import { KeptRead } from '../../utils/keptRead';
import { serializeFigures } from '../../utils/serializeFigures';
import { validatorsQueueDailyEnabled } from '../../utils/validators-switches';
import type { SerializedAnswer } from '../perps/perps.markets';
import { absent, makeBlock, partOf } from './validators.blocks';
import { dayOf } from './validators.history';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface ValidatorsQueueHistoryDeps {
  days: (from: string, limit: number) => Promise<ValidatorQueueDayRow[]>;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): ValidatorsQueueHistoryDeps => ({ days: readValidatorQueueDays, enabled: validatorsQueueDailyEnabled, now: Date.now });

/** The answer of `GET /validators/queue/history`, from our own table alone: no upstream call. */
export class ValidatorsQueueHistoryService {
  private static instance: ValidatorsQueueHistoryService;
  private readonly kept: KeptRead<ValidatorsQueueHistoryData>;

  constructor(private readonly deps: ValidatorsQueueHistoryDeps = defaultDeps()) {
    this.kept = new KeptRead({
      failure: 'Validators section: the history of the queue could not be read',
      everyMs: QUEUE_HISTORY_EVERY_MS,
      retryMs: QUEUE_HISTORY_RETRY_MS,
      read: async (now) => {
        const days = await deps.days(dayOf(now - (HISTORY_DAYS - 1) * DAY_MS), HISTORY_DAYS);
        return { since: days[0]?.day ?? null, days };
      },
      now: deps.now,
    });
  }

  public static getInstance(): ValidatorsQueueHistoryService {
    if (!ValidatorsQueueHistoryService.instance) ValidatorsQueueHistoryService.instance = new ValidatorsQueueHistoryService();
    return ValidatorsQueueHistoryService.instance;
  }

  public async history(): Promise<SerializedAnswer> {
    return serializeFigures('validators-queue-history', await this.block());
  }

  private async block(): Promise<ValidatorsQueueHistory> {
    if (!this.deps.enabled()) return makeBlock<ValidatorsQueueHistoryData>([absent(VALIDATORS_REASON.QUEUE_HISTORY_OFF)], [], () => ({ since: null, days: [] }));
    const copy = await this.kept.get();
    return makeBlock([partOf(copy, QUEUE_HISTORY_STALE_MS, this.deps.now(), VALIDATORS_REASON.HISTORY_NO_DATA)], [], () => copy!.data);
  }
}
