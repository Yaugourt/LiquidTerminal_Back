import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { defaultTradersInputs, type TradersInputs } from './traders.inputs';
import { buildTradersOverview, hasTradersData, type TradersOverviewInput } from './traders.overview';
import { tradersEnabled } from './traders.switches';

/** What the service leans on. Every one has a default; the tests and the recordings give fakes. */
export interface TradersOverviewDeps {
  inputs: TradersInputs;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (inputs: TradersInputs): TradersOverviewDeps => ({ inputs, enabled: tradersEnabled, now: Date.now });

/** The reads of the Overview, each failing on its own (a failed read is null, its block says why). */
export async function readOverviewInput(inputs: TradersInputs, now: () => number): Promise<TradersOverviewInput> {
  const safe = <T>(read: () => Promise<T | null>): Promise<T | null> => read().catch(() => null);
  const [file, active, r7, r30, rAll, top, series, liquidated, cohort, vaults] = await Promise.all([
    safe(inputs.file),
    safe(inputs.active24h),
    safe(() => inputs.ranking('7d', 'volume', 1)),
    safe(() => inputs.ranking('30d', 'volume', 1)),
    safe(() => inputs.ranking('all', 'volume', 1)),
    safe(() => inputs.ranking('7d', 'pnl', 5)),
    safe(inputs.series),
    safe(() => inputs.liquidated('24h')),
    safe(inputs.cohort),
    safe(inputs.vaults),
  ]);
  return { file, active, rankings: { '7d': r7, '30d': r30, all: rAll }, top, series, liquidated, cohort, vaults, now: now() };
}

/**
 * The answer of `GET /traders/overview`: the section's inputs as the Overview's blocks. Each input keeps its own read
 * for its memo time, so building the answer is a pass over copies. The ETag is a hash of the whole body, read times
 * included, so a poll that finds the same figures gets a 304.
 */
export class TradersOverviewService {
  private static instance: TradersOverviewService;

  constructor(private readonly deps: TradersOverviewDeps = defaultDeps(defaultTradersInputs())) {}

  public static getInstance(): TradersOverviewService {
    if (!TradersOverviewService.instance) TradersOverviewService.instance = new TradersOverviewService();
    return TradersOverviewService.instance;
  }

  /** The serialized answer; null when the section is off or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const input = await readOverviewInput(this.deps.inputs, this.deps.now);
    const overview = buildTradersOverview(input);
    if (!hasTradersData(overview)) return null;
    return serializeFigures('traders-overview', overview);
  }
}
