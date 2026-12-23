/**
 * The recorded results the settlement tests run on, and fakes around the tracker. All real readings:
 * - `settled-results-2026-12-07.json`: the 896 results of the pages of our own `/indexer/hip4/settlements` read on
 *   2026-12-07 (rows enriched by that route: they carry `question_name`), reduced to the fields that are read;
 * - `settled-outcomes-2026-12-07.json`: Hyperliquid's `settledOutcome` answers for 60 outcomes, read on 2026-12-07 and 08;
 * - `provider-raw-2026-12-08.json`: the data provider's own `/hip4/settlements` and `/hip4/markets?status=settled`
 *   first pages (10 rows each) as it sends them;
 * - `settlements-route-2026-12-07.json`: 17 rows of our route.
 * The market lists are the recorded ones of `recorded.ts`.
 */
import type { Hip4DigestRead } from '../../../src/services/hip4/hip4.digest.service';
import { buildHip4Digest } from '../../../src/services/hip4/hip4.digest';
import { Hip4SettlementsService, type Hip4SettlementsDeps } from '../../../src/services/hip4/hip4.settlements.service';
import { Hip4SettledStore, type Hip4SettledIo } from '../../../src/services/hip4/hip4.settled-store';
import { AT_0010, LATER_AT, LATER_META, META_0010, RECORDED_AT, SPOT_RAW_0010, recordedContexts, recordedCopy } from './recorded';
import results from './settled-results-2026-12-07.json';
import outcomes from './settled-outcomes-2026-12-07.json';

/** The 896 recorded results as the route sent them. */
export const RECORDED_RESULTS: Array<Record<string, unknown>> = (results.rows as unknown[][]).map((values) => Object.fromEntries(results.fields.map((field, at) => [field, values[at]])));

/** Hyperliquid's answers, by outcome id. */
export const RECORDED_OUTCOMES = outcomes as unknown as Record<string, { settleFraction: string; details: string }>;

/** The digest read of one recorded market list, as the digest service gives it. */
export function digestRead(o: { meta?: unknown; at?: number; contexts?: unknown; unreadRows?: number } = {}): Hip4DigestRead {
  const at = o.at ?? RECORDED_AT;
  const copy = { ...recordedCopy({ meta: o.meta, at }), ...(o.unreadRows === undefined ? {} : { unreadRows: o.unreadRows }) };
  const contexts = o.contexts === null ? null : recordedContexts(o.contexts);
  return { copy, digest: buildHip4Digest({ copy, contexts }), contextsAt: contexts ? at : null, key: String(at) };
}

/** The three recorded readings in their order: 2026-12-07 08:56, 2026-12-08 00:10 and 14:56. */
export const READINGS = {
  first: (): Hip4DigestRead => digestRead(),
  second: (): Hip4DigestRead => digestRead({ meta: META_0010, at: AT_0010, contexts: SPOT_RAW_0010 }),
  third: (): Hip4DigestRead => digestRead({ meta: LATER_META, at: LATER_AT, contexts: null }),
};

/** Redis as a Map; `down` refuses everything, `failWrite` the writes only. A write is all or nothing, as a transaction. */
export class FakeSettledIo implements Hip4SettledIo {
  public readonly values = new Map<string, string>();
  public down = false;
  public failWrite = false;
  public writes: Array<string[]> = [];

  public read = async (keys: string[]): Promise<(string | null)[]> => {
    if (this.down) throw new Error('down');
    return keys.map((key) => this.values.get(key) ?? null);
  };

  public write = async (set: Array<[string, string]>, remove: string[]): Promise<void> => {
    if (this.down || this.failWrite) throw new Error('down');
    for (const [key, value] of set) this.values.set(key, value);
    for (const key of remove) this.values.delete(key);
    this.writes.push(set.map(([key]) => key));
  };

  public json<T = Record<string, any>>(key: string): T {
    return JSON.parse(this.values.get(key) as string) as T;
  }
}

export interface TrackerHarness {
  tracker: Hip4SettlementsService;
  io: FakeSettledIo;
  clock: { now: number };
  /** What the digest service answers. */
  reading: { read: Hip4DigestRead };
  provider: { rows: unknown[]; markets: unknown[]; down: boolean };
  settledOutcome: jest.Mock<Promise<unknown>, [number]>;
  settlements: jest.Mock<Promise<unknown>, [{ limit: number; offset: number }]>;
  markets: jest.Mock<Promise<unknown>, [{ outcome_id?: number; limit?: number; offset?: number }]>;
  room: { has: boolean };
  /** Passes until `ms` have gone by, one every 30 s. */
  run(ms?: number): Promise<void>;
  /** Takes a new reading, at its own time, and runs one pass. */
  read(read: Hip4DigestRead): Promise<void>;
  /** A second process over the same Redis. */
  restart(): TrackerHarness;
}

/** The tracker over fakes: nothing connects anywhere. */
export function trackerHarness(io: FakeSettledIo = new FakeSettledIo(), overrides: Partial<Hip4SettlementsDeps> = {}, from?: TrackerHarness): TrackerHarness {
  const clock = from?.clock ?? { now: RECORDED_AT + 1_000 };
  const reading = from?.reading ?? { read: READINGS.first() };
  const provider = from?.provider ?? { rows: [], markets: [], down: false };
  const room = from?.room ?? { has: true };
  const settledOutcome = jest.fn<Promise<unknown>, [number]>(async (id) => RECORDED_OUTCOMES[id] && { spec: { outcome: id }, ...RECORDED_OUTCOMES[id] });
  const settlements = jest.fn<Promise<unknown>, [{ limit: number; offset: number }]>(async ({ limit, offset }) => {
    if (provider.down) throw new Error('down');
    return provider.rows.slice(offset, offset + limit);
  });
  const markets = jest.fn<Promise<unknown>, [{ outcome_id?: number; limit?: number; offset?: number }]>(async ({ outcome_id, limit = 100, offset = 0 }) => {
    if (provider.down) throw new Error('down');
    if (outcome_id !== undefined) return provider.markets.filter((row) => (row as { outcome_id: number }).outcome_id === outcome_id);
    return provider.markets.slice(offset, offset + limit);
  });
  const tracker = new Hip4SettlementsService({
    store: new Hip4SettledStore(io, () => clock.now),
    digest: async () => reading.read,
    settledOutcome,
    settlements,
    markets,
    hasRoom: () => room.has,
    exclusive: (pass) => pass(),
    now: () => clock.now,
    enabled: () => true,
    ...overrides,
  });
  const harness: TrackerHarness = {
    tracker,
    io,
    clock,
    reading,
    provider,
    settledOutcome,
    settlements,
    markets,
    room,
    run: async (ms = 0) => {
      const until = clock.now + ms;
      await tracker.tick();
      while (clock.now + 30_000 <= until) {
        clock.now += 30_000;
        await tracker.tick();
      }
      clock.now = until;
    },
    read: async (read) => {
      reading.read = read;
      clock.now = Math.max(clock.now, (read.copy?.readAt ?? 0) + 1_000);
      await tracker.tick();
    },
    restart: () => trackerHarness(io, overrides, harness),
  };
  return harness;
}
