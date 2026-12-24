import { BUILDER_CODES_CONCENTRATION_ROWS, BUILDER_CODES_OVERVIEW_MEMO_MS, BUILDER_CODES_OVERVIEW_TOP } from '../../constants/builder-codes';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { indexerInputs, type BuilderCodesInputs } from './builder-codes.inputs';
import { buildBuilderCodesOverview, hasBuilderCodesData } from './builder-codes.overview';
import { withheldNames } from './builder-codes.rows';
import { builderCodesEnabled } from './builder-codes.switches';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface BuilderCodesOverviewDeps {
  inputs: BuilderCodesInputs;
  enabled: () => boolean;
  withheld: () => ReadonlySet<string>;
  now: () => number;
}

const defaultDeps = (): BuilderCodesOverviewDeps => ({ inputs: indexerInputs(), enabled: builderCodesEnabled, withheld: () => withheldNames(), now: Date.now });

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /builder-codes/overview`. Every read it is made of is asked for in the same request, so they are
 * renewed together (each is kept a minute): the totals and the rankings a share compares come from the same minute. The
 * answer is serialized once per set of read times and per 10 seconds; its ETag is a hash of the body, so a page polling
 * every minute gets a 304 until a read is renewed.
 */
export class BuilderCodesOverviewService {
  private static instance: BuilderCodesOverviewService;

  private held: Held | null = null;

  constructor(private readonly deps: BuilderCodesOverviewDeps = defaultDeps()) {}

  public static getInstance(): BuilderCodesOverviewService {
    if (!BuilderCodesOverviewService.instance) BuilderCodesOverviewService.instance = new BuilderCodesOverviewService();
    return BuilderCodesOverviewService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const { inputs } = this.deps;
    const [stats, fees, volume, users, volume30d, fees30d] = await Promise.all([
      inputs.statsAll(),
      inputs.top('24h', 'builderFees', BUILDER_CODES_OVERVIEW_TOP),
      inputs.top('24h', 'volume', BUILDER_CODES_OVERVIEW_TOP),
      inputs.top('24h', 'users', BUILDER_CODES_OVERVIEW_TOP),
      inputs.top('30d', 'volume', BUILDER_CODES_CONCENTRATION_ROWS),
      inputs.top('30d', 'builderFees', BUILDER_CODES_CONCENTRATION_ROWS),
    ]);
    const now = this.deps.now();
    const withheld = this.deps.withheld();
    const times = [stats, fees, volume, users, volume30d, fees30d].map((entry) => entry?.readAt ?? 'none').join(',');
    const key = `${times}|${[...withheld].sort().join(',')}|${Math.floor(now / BUILDER_CODES_OVERVIEW_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;
    const overview = buildBuilderCodesOverview({ stats, top: { builderFees: fees, volume, users }, largest30d: { volume: volume30d, builderFees: fees30d }, withheld, now });
    if (!hasBuilderCodesData(overview)) return null;
    const answer = serializeFigures('builder-codes-overview', overview);
    this.held = { key, answer };
    return answer;
  }
}
