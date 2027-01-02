import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildTradersDistribution, hasDistributionData } from './traders.distribution';
import { defaultTradersInputs, type TradersInputs } from './traders.inputs';
import { tradersEnabled } from './traders.switches';

export interface TradersDistributionDeps {
  inputs: TradersInputs;
  enabled: () => boolean;
  now: () => number;
}

export class TradersDistributionService {
  private static instance: TradersDistributionService;

  constructor(private readonly deps: TradersDistributionDeps = { inputs: defaultTradersInputs(), enabled: tradersEnabled, now: Date.now }) {}

  public static getInstance(): TradersDistributionService {
    if (!TradersDistributionService.instance) TradersDistributionService.instance = new TradersDistributionService();
    return TradersDistributionService.instance;
  }

  /** The serialized Distribution; null when the section is off or the ranking file cannot be had (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const safe = <T>(read: () => Promise<T | null>): Promise<T | null> => read().catch(() => null);
    const [file, vaults] = await Promise.all([safe(this.deps.inputs.file), safe(this.deps.inputs.vaults)]);
    const answer = buildTradersDistribution({ file, vaults, now: this.deps.now() });
    if (!hasDistributionData(answer)) return null;
    return serializeFigures('traders-distribution', answer);
  }
}
