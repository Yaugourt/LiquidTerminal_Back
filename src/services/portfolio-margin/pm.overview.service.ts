import { PM_OVERVIEW_MEMO_MS } from '../../constants/portfolio-margin';
import type { PmHistory } from '../../contracts/portfolio-margin/history';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { buildPmHistory, type PmHistoryRead } from './pm.history';
import { buildPmAccountsPage, buildPmOverview, hasPmData, reserveRows, type PmAccountsCopy, type PmInput, type PmRatiosCopy, type PmReservesRead } from './pm.overview';
import { PortfolioMarginService } from './portfolio-margin.service';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface PmOverviewDeps {
  reserves: () => Promise<PmReservesRead>;
  accounts: () => PmAccountsCopy | null;
  scanOff: () => boolean;
  ratios: () => PmRatiosCopy;
  history: (token: number) => Promise<PmHistoryRead>;
  now: () => number;
}

const defaultDeps = (): PmOverviewDeps => {
  const service = PortfolioMarginService.getInstance();
  return {
    reserves: () => service.getReservesRead(),
    accounts: () => service.accountsCopy(),
    scanOff: () => service.scanOff(),
    ratios: () => service.ratiosCopy(),
    history: (token) => service.getHistoryRead(token),
    now: Date.now,
  };
};

/** The outcome of a history request: the answer, a token the section does not list (404), or no reserves to check it against (503). */
export type PmHistoryOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown_token' } | { kind: 'unavailable' };

/**
 * The answers of the Portfolio margin routes, from the reserves read (30 s cache), the scan's accounts and the ratios it
 * holds in memory, and the reserve history (30 min cache). The overview is serialized once per version of its inputs and
 * per 10 seconds; its ETag is a hash of the whole body, read times included, so a poll that finds the same figures gets
 * a 304.
 */
export class PmOverviewService {
  private static instance: PmOverviewService;

  private held: { key: string; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: PmOverviewDeps = defaultDeps()) {}

  public static getInstance(): PmOverviewService {
    if (!PmOverviewService.instance) PmOverviewService.instance = new PmOverviewService();
    return PmOverviewService.instance;
  }

  /** The inputs of every answer; a reserves read that fails is an absent input, never an error of the route. */
  private async input(): Promise<PmInput> {
    let reserves: PmReservesRead | null = null;
    try {
      reserves = await this.deps.reserves();
    } catch (error) {
      logDeduplicator.warn('Portfolio margin: the reserves could not be read', { error: error instanceof Error ? error.message : String(error) });
    }
    return { reserves, accounts: this.deps.accounts(), scanOff: this.deps.scanOff(), ratios: this.deps.ratios(), now: this.deps.now() };
  }

  /** The serialized overview; null when no block has data (a 503). */
  public async overview(): Promise<SerializedAnswer | null> {
    const input = await this.input();
    const overview = buildPmOverview(input);
    if (!hasPmData(overview)) return null;
    const key = `${JSON.stringify(overview.asOf)}|${Math.floor(input.now / PM_OVERVIEW_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;
    const answer = serializeFigures('pm-overview', overview);
    this.held = { key, answer };
    return answer;
  }

  /** One page of a view of the accounts; null when neither the accounts nor the reserves can be read (a 503). */
  public async accountsPage(view: 'borrowers' | 'suppliers', page: number): Promise<SerializedAnswer | null> {
    const answer = buildPmAccountsPage(await this.input(), view, page);
    return answer.list.status === 'unavailable' ? null : serializeFigures('pm-accounts', answer);
  }

  /** The history of a reserve the reserves read lists (a retired token is not listed); the samples are read only then. */
  public async history(token: number): Promise<PmHistoryOutcome> {
    const input = await this.input();
    if (!input.reserves) return { kind: 'unavailable' };
    const reserve = reserveRows(input.reserves.reserves).find((row) => row.token === token);
    if (!reserve) return { kind: 'unknown_token' };
    let read: PmHistoryRead | null = null;
    try {
      read = await this.deps.history(token);
    } catch (error) {
      logDeduplicator.warn('Portfolio margin: the history could not be read', { token, error: error instanceof Error ? error.message : String(error) });
    }
    const history: PmHistory = buildPmHistory(reserve, read, input.now);
    return { kind: 'ok', answer: serializeFigures('pm-history', history) };
  }
}
