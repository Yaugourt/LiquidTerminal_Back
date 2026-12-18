import type { ActivityRequest } from '../../contracts/traders/activity';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildTradersActivity, hasActivityData } from './traders.activity';
import { defaultTradersInputs, type TradersInputs } from './traders.inputs';
import { tradersEnabled } from './traders.switches';

export interface TradersActivityDeps {
  inputs: TradersInputs;
  enabled: () => boolean;
  now: () => number;
}

export class TradersActivityService {
  private static instance: TradersActivityService;

  constructor(private readonly deps: TradersActivityDeps = { inputs: defaultTradersInputs(), enabled: tradersEnabled, now: Date.now }) {}

  public static getInstance(): TradersActivityService {
    if (!TradersActivityService.instance) TradersActivityService.instance = new TradersActivityService();
    return TradersActivityService.instance;
  }

  /**
   * The serialized Activity for one choice (series window, most active window); null when the section is off or nothing
   * could be read (a 503). The counts and rankings are the Overview's reads, behind the same memos.
   */
  public async get(request: ActivityRequest): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const { inputs } = this.deps;
    const safe = <T>(read: () => Promise<T | null>): Promise<T | null> => read().catch(() => null);
    const [active, r7, r30, rAll, series, list, file, vaults] = await Promise.all([
      safe(inputs.active24h),
      safe(() => inputs.ranking('7d', 'volume', 1)),
      safe(() => inputs.ranking('30d', 'volume', 1)),
      safe(() => inputs.ranking('all', 'volume', 1)),
      safe(inputs.seriesKept),
      safe(() => inputs.activeList(request.hours)),
      safe(inputs.file),
      safe(inputs.vaults),
    ]);
    const answer = buildTradersActivity({ request, active, rankings: { '7d': r7, '30d': r30, all: rAll }, series, list, file, vaults, now: this.deps.now() });
    if (!hasActivityData(answer)) return null;
    return serializeFigures('traders-activity', answer);
  }
}
