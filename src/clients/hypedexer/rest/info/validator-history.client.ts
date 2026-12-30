import { HYPEDEXER_API_URL, hypedexerJsonHeaders } from '../shared/hypedexer-api.config';
import { HypeDexerBaseClient } from '../shared/hypedexer-base.client';

const TIMEOUT_MS = 20_000;

/**
 * The stake of every validator in the past, `POST /info {type: 'validatorAprHistory'}`: rows `{time, validator, predictedApr,
 * stake, uptimeFraction}` with `stake` in units of 1e-8 HYPE, the NEWEST `limit` rows of the window. It is the provider's own
 * type: Hyperliquid has none, and gives only the register of the moment. No status, no commission, no name.
 *
 * A PAID read made by `scripts/backfill-validator-stakes.ts` alone, one call at a time: nothing in the server loads this file.
 */
export class ValidatorHistoryClient extends HypeDexerBaseClient {
  private billed: number | null = null;

  constructor() {
    super(HYPEDEXER_API_URL, hypedexerJsonHeaders);
  }

  protected override onBilled(credits: number): void {
    this.billed = (this.billed ?? 0) + credits;
  }

  /** One attempt. `billed`: what the answer's own header says it cost, null when it says nothing. */
  public async read(startTime: number, endTime: number, limit: number): Promise<{ rows: unknown[]; billed: number | null }> {
    this.billed = null;
    const body = JSON.stringify({ type: 'validatorAprHistory', startTime, endTime, limit });
    const rows = await this.fetchWithTimeout<unknown>('/info', { method: 'POST', body }, TIMEOUT_MS);
    if (!Array.isArray(rows)) throw new Error('Unexpected validatorAprHistory payload');
    return { rows, billed: this.billed };
  }
}
