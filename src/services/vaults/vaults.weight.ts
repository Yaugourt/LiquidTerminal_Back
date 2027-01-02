import { VISIT_WEIGHT_PER_MINUTE } from '../../constants/vaults';

const MINUTE_MS = 60_000;

/**
 * What visits to single vaults may spend of Hyperliquid's weight, the whole process together: any address of the list is a
 * read nobody made before, so the number of visitors must not decide the spend. Counted per clock minute.
 */
export class VisitBudget {
  private minute = 0;
  private spent = 0;

  constructor(
    private readonly now: () => number,
    private readonly limit = VISIT_WEIGHT_PER_MINUTE
  ) {}

  /** Takes the weight when it fits; false: the read must wait. */
  public take(weight: number): boolean {
    this.roll();
    if (this.spent + weight > this.limit) return false;
    this.spent += weight;
    return true;
  }

  /** Adds what an answer turned out to cost, known only once it is there. */
  public add(weight: number): void {
    this.roll();
    this.spent += weight;
  }

  private roll(): void {
    const minute = Math.floor(this.now() / MINUTE_MS);
    if (minute === this.minute) return;
    this.minute = minute;
    this.spent = 0;
  }
}
