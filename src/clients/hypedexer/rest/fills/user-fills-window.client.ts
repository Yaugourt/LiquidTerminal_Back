import { HYPEDEXER_API_URL, hypedexerJsonHeaders } from '../shared/hypedexer-api.config';
import { HypeDexerBaseClient } from '../shared/hypedexer-base.client';

/** One page of an account's fills in a time window, with the number of rows the whole window holds (null when not given). */
export interface UserFillsPage {
  rows: Record<string, unknown>[];
  total: number | null;
}

/**
 * `GET /fills/user/{address}` over a time window, oldest first, keeping `total_count` (the shared fills client drops the
 * envelope). Used by the one-time history fill of the Assistance Fund's days only: about 2 credits a call plus 1 per 10
 * rows (an estimate).
 */
export class HypeDexerUserFillsWindowClient extends HypeDexerBaseClient {
  private static instance: HypeDexerUserFillsWindowClient;

  constructor() {
    super(HYPEDEXER_API_URL, hypedexerJsonHeaders);
  }

  public static getInstance(): HypeDexerUserFillsWindowClient {
    if (!HypeDexerUserFillsWindowClient.instance) HypeDexerUserFillsWindowClient.instance = new HypeDexerUserFillsWindowClient();
    return HypeDexerUserFillsWindowClient.instance;
  }

  public async page(address: string, startTime: number, endTime: number, limit: number): Promise<UserFillsPage> {
    const query = new URLSearchParams({ start_time: new Date(startTime).toISOString(), end_time: new Date(endTime).toISOString(), order: 'ASC', limit: String(limit) });
    const answer = (await this.getEnvelope(`/fills/user/${encodeURIComponent(address)}?${query}`)) as { success?: boolean; data?: unknown; total_count?: unknown } | null;
    if (!answer || answer.success === false || !Array.isArray(answer.data)) throw new Error('Unexpected fills payload');
    return { rows: answer.data as Record<string, unknown>[], total: typeof answer.total_count === 'number' ? answer.total_count : null };
  }
}
