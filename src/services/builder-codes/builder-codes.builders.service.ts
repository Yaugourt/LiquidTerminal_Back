import { BUILDER_CODES_BUILDERS_ROWS, BUILDER_CODES_OVERVIEW_MEMO_MS } from '../../constants/builder-codes';
import type { BuilderCodesBuildersQuery } from '../../contracts/builder-codes/builders';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { buildBuilderCodesBuilders, hasBuildersData } from './builder-codes.builders';
import { indexerInputs } from './builder-codes.inputs';
import type { BuilderCodesOverviewDeps } from './builder-codes.overview.service';
import { withheldNames } from './builder-codes.rows';
import { builderCodesEnabled } from './builder-codes.switches';

const defaultDeps = (): BuilderCodesOverviewDeps => ({ inputs: indexerInputs(), enabled: builderCodesEnabled, withheld: () => withheldNames(), now: Date.now });

/**
 * The answer of `GET /builder-codes/builders`: one ranking of the data indexer (100 rows, the window and sort asked) and
 * the totals of the four windows, read in the same request and kept a minute each, so the shares compare reads of the
 * same minute. Serialized once per query, set of read times and 10 seconds.
 */
export class BuilderCodesBuildersService {
  private static instance: BuilderCodesBuildersService;

  private readonly held = new Map<string, { key: string; answer: SerializedAnswer }>();

  constructor(private readonly deps: BuilderCodesOverviewDeps = defaultDeps()) {}

  public static getInstance(): BuilderCodesBuildersService {
    if (!BuilderCodesBuildersService.instance) BuilderCodesBuildersService.instance = new BuilderCodesBuildersService();
    return BuilderCodesBuildersService.instance;
  }

  /** The serialized answer; null when the section is off or the ranking could not be read (a 503). */
  public async get(query: BuilderCodesBuildersQuery): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const [ranking, stats] = await Promise.all([this.deps.inputs.top(query.window, query.sort, BUILDER_CODES_BUILDERS_ROWS), this.deps.inputs.statsAll()]);
    const now = this.deps.now();
    const withheld = this.deps.withheld();
    const queryKey = `${query.window}:${query.sort}`;
    const key = `${ranking?.readAt ?? 'none'},${stats?.readAt ?? 'none'}|${[...withheld].sort().join(',')}|${Math.floor(now / BUILDER_CODES_OVERVIEW_MEMO_MS)}`;
    const held = this.held.get(queryKey);
    if (held?.key === key) return held.answer;
    const answer = buildBuilderCodesBuilders({ query, ranking, stats, withheld, now });
    if (!hasBuildersData(answer)) return null;
    const serialized = serializeFigures(`builder-codes-builders-${queryKey}`, answer);
    this.held.set(queryKey, { key, answer: serialized });
    return serialized;
  }
}
