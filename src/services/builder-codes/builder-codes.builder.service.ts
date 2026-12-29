import {
  BUILDER_CODES_BUILDER_USERS,
  BUILDER_CODES_HISTORY_BEHIND_DAYS,
  BUILDER_CODES_HISTORY_DAYS,
  BUILDER_CODES_HISTORY_KEEP,
  BUILDER_CODES_HISTORY_STATEMENT_TIMEOUT_MS,
  BUILDER_CODES_OVERVIEW_MEMO_MS,
  BUILDER_CODES_TRENDS_MEMO_MS,
  type BuilderCodesWindow,
} from '../../constants/builder-codes';
import { BuilderDailyRepository, type BuilderOwnDays } from '../../repositories/prisma/builder-daily.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { addDays, isoDay } from '../builders/builder-growth.util';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildBuilderCodesBuilder, hasBuilderData } from './builder-codes.builder';
import { indexerInputs } from './builder-codes.inputs';
import type { BuilderCodesOverviewDeps } from './builder-codes.overview.service';
import { withheldNames } from './builder-codes.rows';
import { builderCodesEnabled } from './builder-codes.switches';

export interface BuilderCodesBuilderDeps extends BuilderCodesOverviewDeps {
  /** The read of the daily table for one builder; throws when the table cannot be read. */
  history: (address: string, closedDay: string) => Promise<BuilderOwnDays>;
}

const defaultDeps = (): BuilderCodesBuilderDeps => {
  const repository = new BuilderDailyRepository();
  return {
    inputs: indexerInputs(),
    history: (address, closedDay) =>
      repository.readBuilderDays({ address, from: addDays(closedDay, -(BUILDER_CODES_HISTORY_DAYS - 1 + BUILDER_CODES_HISTORY_BEHIND_DAYS)), to: closedDay, timeoutMs: BUILDER_CODES_HISTORY_STATEMENT_TIMEOUT_MS }),
    enabled: builderCodesEnabled,
    withheld: () => withheldNames(),
    now: Date.now,
  };
};

/** Keeps the entry as the newest one, and drops the oldest past `most`. */
function keep<T>(map: Map<string, T>, key: string, value: T, most: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > most) map.delete(map.keys().next().value as string);
}

/**
 * The answer of `GET /builder-codes/builders/:address`: the builder's own read, its users and the totals of the four
 * windows, asked for together and kept a minute each, and its last weeks in the daily table, read at most once a minute per
 * address in this process (a failed read serves the last one, dated by its own time). Serialized once per address, window,
 * set of read times and 10 s (at most 500 kept in a process, the oldest dropped first).
 */
export class BuilderCodesBuilderService {
  private static instance: BuilderCodesBuilderService;

  private readonly held = new Map<string, { key: string; answer: SerializedAnswer }>();
  private readonly histories = new Map<string, BuilderOwnDays>();
  private readonly inflight = new Map<string, Promise<BuilderOwnDays | null>>();

  constructor(private readonly deps: BuilderCodesBuilderDeps = defaultDeps()) {}

  public static getInstance(): BuilderCodesBuilderService {
    if (!BuilderCodesBuilderService.instance) BuilderCodesBuilderService.instance = new BuilderCodesBuilderService();
    return BuilderCodesBuilderService.instance;
  }

  private async historyOf(address: string, closedDay: string): Promise<BuilderOwnDays | null> {
    const last = this.histories.get(address);
    if (last && this.deps.now() - last.readAt < BUILDER_CODES_TRENDS_MEMO_MS) return last;
    const running = this.inflight.get(address);
    if (running) return running;
    const read = (async () => {
      try {
        const fresh = { ...(await this.deps.history(address, closedDay)), readAt: this.deps.now() };
        keep(this.histories, address, fresh, BUILDER_CODES_HISTORY_KEEP);
        return fresh;
      } catch (error) {
        logDeduplicator.warn('Builder codes: the daily table could not be read for one builder', { error: error instanceof Error ? error.message : String(error) });
        return last ?? null;
      } finally {
        this.inflight.delete(address);
      }
    })();
    this.inflight.set(address, read);
    return read;
  }

  /** The serialized answer; null when the section is off or nothing about the builder could be read (a 503). */
  public async get(rawAddress: string, window: BuilderCodesWindow): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const { inputs } = this.deps;
    if (!inputs.builder || !inputs.builderUsers) return null;
    const address = rawAddress.toLowerCase();
    const closedDay = addDays(isoDay(new Date(this.deps.now())), -1);
    const [builder, users, stats, history] = await Promise.all([
      inputs.builder(address, window),
      inputs.builderUsers(address, window, BUILDER_CODES_BUILDER_USERS),
      inputs.statsAll(),
      this.historyOf(address, closedDay),
    ]);
    const now = this.deps.now();
    const withheld = this.deps.withheld();
    const queryKey = `${address}:${window}`;
    const key = `${builder?.readAt ?? 'none'},${users?.readAt ?? 'none'},${stats?.readAt ?? 'none'},${history?.readAt ?? 'none'}|${[...withheld].sort().join(',')}|${Math.floor(now / BUILDER_CODES_OVERVIEW_MEMO_MS)}`;
    const held = this.held.get(queryKey);
    if (held?.key === key) return held.answer;
    const answer = buildBuilderCodesBuilder({ address, window, builder, users, stats, history, withheld, usersLimit: BUILDER_CODES_BUILDER_USERS, now });
    if (!hasBuilderData(answer)) return null;
    const serialized = serializeFigures(`builder-codes-builder-${queryKey}`, answer);
    keep(this.held, queryKey, { key, answer: serialized }, 500);
    return serialized;
  }
}
