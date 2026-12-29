import { POSITIONING_POSITIONS_KEY } from '../../constants/traders.exposure';
import { positionsCopySchema, type PositionsCopy } from '../../contracts/traders/exposure';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { defaultTradersInputs, type TradersInputs } from './traders.inputs';
import { buildTradersExposure, hasExposureData } from './traders.exposure';
import { tradersEnabled } from './traders.switches';

/** What the Exposure service leans on: the section's shared inputs plus the positions copy. */
export interface TradersExposureDeps {
  inputs: Pick<TradersInputs, 'file' | 'vaults' | 'liquidated' | 'rates'>;
  positions: () => Promise<PositionsCopy | null>;
  enabled: () => boolean;
  now: () => number;
}

/** The positions copy of the positioning loop (one Redis GET); null when it is missing or does not fit the contract. */
export async function readPositionsCopy(): Promise<PositionsCopy | null> {
  try {
    const raw = await redisService.get(POSITIONING_POSITIONS_KEY);
    if (!raw) return null;
    const parsed = positionsCopySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    logDeduplicator.warn('Traders: the positions copy could not be read', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

export class TradersExposureService {
  private static instance: TradersExposureService;

  constructor(private readonly deps: TradersExposureDeps = { inputs: defaultTradersInputs(), positions: readPositionsCopy, enabled: tradersEnabled, now: Date.now }) {}

  public static getInstance(): TradersExposureService {
    if (!TradersExposureService.instance) TradersExposureService.instance = new TradersExposureService();
    return TradersExposureService.instance;
  }

  /** The serialized Exposure; null when the section is off or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const safe = <T>(read: () => Promise<T | null>): Promise<T | null> => read().catch(() => null);
    const { inputs } = this.deps;
    const [positions, liquidated, file, vaults, rates] = await Promise.all([safe(this.deps.positions), safe(() => inputs.liquidated('24h')), safe(inputs.file), safe(inputs.vaults), safe(inputs.rates)]);
    const answer = buildTradersExposure({ positions, liquidated, file, vaults, rates, now: this.deps.now() });
    if (!hasExposureData(answer)) return null;
    return serializeFigures('traders-exposure', answer);
  }
}
