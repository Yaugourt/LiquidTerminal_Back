import { DAY_MS, OWN_STALE_MS, QUEUE_STALE_MS, RANKING_STALE_MS, READING_KEEP_MS, REGISTER_STALE_MS, SPOT_STALE_MS } from '../../constants/validators';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import type { Known } from './validators.addresses';
import { absent, partOf, type Copy, type Part } from './validators.blocks';
import { everyDay, type RegisterDay, type StakeDay } from './validators.history';
import type { Withdrawal } from './validators.queue';
import type { OwnReading } from './validators.reading';
import type { Register, RegisterRow } from './validators.register';

/** Every staker, the largest first. */
export type Ranking = readonly { address: string; amount: number }[];

/** What the pages are built from; each copy has its own read time, null when there is none. */
export interface ValidatorsInputs {
  now: number;
  register: Copy<Register> | null;
  supply: Copy<number> | null;
  known: Known;
  own: ReadonlyMap<string, OwnReading>;
  /** Null: the database could not be read. Empty: nothing stored yet. Oldest first. */
  days: RegisterDay[] | null;
  /** The days before them written by hand from the provider's history. Empty: none was. Null: the database could not be read. */
  earlierDays: StakeDay[] | null;
  queueAll: Copy<Withdrawal[]> | null;
  /** Asked by the Stakers page only: its source sends the whole list. */
  ranking: Copy<Ranking> | null;
}

export const registerPart = ({ register, now }: ValidatorsInputs): Part => partOf(register, REGISTER_STALE_MS, now, VALIDATORS_REASON.REGISTER_NO_DATA);
export const supplyPart = ({ supply, now }: ValidatorsInputs): Part => partOf(supply, SPOT_STALE_MS, now, VALIDATORS_REASON.SUPPLY_NO_DATA);
export const queueAllPart = ({ queueAll, now }: ValidatorsInputs): Part => partOf(queueAll, QUEUE_STALE_MS, now, VALIDATORS_REASON.QUEUE_NO_DATA);
export const rankingPart = ({ ranking, now }: ValidatorsInputs): Part => partOf(ranking, RANKING_STALE_MS, now, VALIDATORS_REASON.RANKING_NO_DATA);

/** The stored days carry their own times in the data: a day of last month is not an old reading. Stale when the record stopped. */
export function daysPart({ days, now }: ValidatorsInputs): Part {
  if (!days) return absent(VALIDATORS_REASON.HISTORY_NO_DATA);
  if (days.length === 0) return absent(VALIDATORS_REASON.HISTORY_NOT_STARTED);
  const stale = now - days[days.length - 1].readAt > 2 * DAY_MS;
  return { present: true, times: [], stale, reasons: stale ? [VALIDATORS_REASON.COPY_STALE] : [] };
}

/** Every stored day, for a chart over time; `flag` says when the ones written by hand could not be read. */
export function allDays({ days, earlierDays }: ValidatorsInputs, flag: (reason: string) => void): StakeDay[] {
  if (!earlierDays) flag(VALIDATORS_REASON.EARLIER_DAYS_NO_DATA);
  return everyDay(days ?? [], earlierDays ?? []);
}

export function ownOf({ own, now }: ValidatorsInputs, { ref }: RegisterRow): OwnReading | null {
  const reading = own.get(ref.address);
  return reading && now - reading.readAt <= READING_KEEP_MS ? reading : null;
}
/** The own stakes of these validators together. */
export function ownPart(inputs: ValidatorsInputs, rows: readonly RegisterRow[]): Part {
  const times = rows.flatMap((row) => ownOf(inputs, row)?.readAt ?? []);
  if (times.length === 0) return absent(VALIDATORS_REASON.OWN_NO_DATA);
  const stale = inputs.now - Math.min(...times) > OWN_STALE_MS;
  return { present: true, times: [Math.min(...times), Math.max(...times)], stale, reasons: stale ? [VALIDATORS_REASON.COPY_STALE] : [] };
}
