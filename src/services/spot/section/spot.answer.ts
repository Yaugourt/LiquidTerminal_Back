import { SPOT_ANSWER_CLOCK_MS, SPOT_ANSWER_MEMO_MS } from '../../../constants/spot';
import { serializeFigures } from '../../../utils/serializeFigures';
import { SingleFlight } from '../../../utils/singleFlight';
import type { SerializedAnswer } from '../../perps/perps.markets';

/** What one page's answer is made of. */
export interface SpotAnswerSpec<Input extends { now: number }> {
  /** The prefix of the ETag. */
  name: string;
  now: () => number;
  /** False while the section is switched off: nothing is then read. */
  enabled: () => boolean;
  /** Every copy of this moment. None of them calls an upstream. */
  input: () => Promise<Input>;
  /** What of the input the answer changes with: the readers give the same object until a copy changes. */
  copies: (input: Input) => unknown[];
  /** The page's blocks; null when none has anything to show. */
  build: (input: Input) => object | null;
}

const same = (a: unknown[], b: unknown[]): boolean => a.every((value, index) => Object.is(value, b[index]));

/**
 * One page's answer, serialized with its ETag once per change of a copy (and once a minute without one: ages and the UTC
 * day move with time), the copies looked at most every 5 seconds. A request starts no upstream call and no query.
 */
export class SpotAnswer<Input extends { now: number }> {
  private held: { at: number; madeOf: unknown[]; answer: SerializedAnswer } | null = null;
  private readonly flight = new SingleFlight();

  constructor(private readonly spec: SpotAnswerSpec<Input>) {}

  /** The serialized answer; null when switched off or no block has data (a 503). */
  public get(): Promise<SerializedAnswer | null> {
    if (!this.spec.enabled()) return Promise.resolve(null);
    const age = this.held ? this.spec.now() - this.held.at : -1;
    if (this.held && age >= 0 && age < SPOT_ANSWER_MEMO_MS) return Promise.resolve(this.held.answer);
    return this.flight.run(this.spec.name, () => this.refresh());
  }

  private async refresh(): Promise<SerializedAnswer | null> {
    const input = await this.spec.input();
    const madeOf = [...this.spec.copies(input), Math.floor(input.now / SPOT_ANSWER_CLOCK_MS)];
    if (this.held && same(this.held.madeOf, madeOf)) {
      this.held.at = input.now;
      return this.held.answer;
    }
    const answer = this.spec.build(input);
    if (!answer) return null;
    this.held = { at: input.now, madeOf, answer: serializeFigures(this.spec.name, answer) };
    return this.held.answer;
  }
}

/** A copy that cannot be read is null: its blocks say so. */
export const orNull = <T>(read: Promise<T | null>): Promise<T | null> => read.catch(() => null);

/** A poller's copy as stored; null when there is none or it is not JSON. */
export function storedJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
