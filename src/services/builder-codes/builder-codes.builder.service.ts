import { BUILDER_CODES_BUILDER_USERS, BUILDER_CODES_OVERVIEW_MEMO_MS, type BuilderCodesWindow } from '../../constants/builder-codes';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { buildBuilderCodesBuilder, hasBuilderData } from './builder-codes.builder';
import { indexerInputs } from './builder-codes.inputs';
import type { BuilderCodesOverviewDeps } from './builder-codes.overview.service';
import { withheldNames } from './builder-codes.rows';
import { builderCodesEnabled } from './builder-codes.switches';

const defaultDeps = (): BuilderCodesOverviewDeps => ({ inputs: indexerInputs(), enabled: builderCodesEnabled, withheld: () => withheldNames(), now: Date.now });

/**
 * The answer of `GET /builder-codes/builders/:address`: the builder's own read, its users and the totals of the four
 * windows, asked for together and kept a minute each. Serialized once per address, window, set of read times and 10 s
 * (at most 500 kept in a process, the oldest dropped first).
 */
export class BuilderCodesBuilderService {
  private static instance: BuilderCodesBuilderService;

  private readonly held = new Map<string, { key: string; answer: SerializedAnswer }>();

  constructor(private readonly deps: BuilderCodesOverviewDeps = defaultDeps()) {}

  public static getInstance(): BuilderCodesBuilderService {
    if (!BuilderCodesBuilderService.instance) BuilderCodesBuilderService.instance = new BuilderCodesBuilderService();
    return BuilderCodesBuilderService.instance;
  }

  /** The serialized answer; null when the section is off or neither the builder nor its users could be read (a 503). */
  public async get(rawAddress: string, window: BuilderCodesWindow): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const { inputs } = this.deps;
    if (!inputs.builder || !inputs.builderUsers) return null;
    const address = rawAddress.toLowerCase();
    const [builder, users, stats] = await Promise.all([inputs.builder(address, window), inputs.builderUsers(address, window, BUILDER_CODES_BUILDER_USERS), inputs.statsAll()]);
    const now = this.deps.now();
    const withheld = this.deps.withheld();
    const queryKey = `${address}:${window}`;
    const key = `${builder?.readAt ?? 'none'},${users?.readAt ?? 'none'},${stats?.readAt ?? 'none'}|${[...withheld].sort().join(',')}|${Math.floor(now / BUILDER_CODES_OVERVIEW_MEMO_MS)}`;
    const held = this.held.get(queryKey);
    if (held?.key === key) return held.answer;
    const answer = buildBuilderCodesBuilder({ address, window, builder, users, stats, withheld, usersLimit: BUILDER_CODES_BUILDER_USERS, now });
    if (!hasBuilderData(answer)) return null;
    const serialized = serializeFigures(`builder-codes-builder-${queryKey}`, answer);
    this.held.delete(queryKey);
    this.held.set(queryKey, { key, answer: serialized });
    if (this.held.size > 500) this.held.delete(this.held.keys().next().value as string);
    return serialized;
  }
}
