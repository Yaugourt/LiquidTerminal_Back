import { readPerpContextsCopy, type PerpContextsCopy } from '../../clients/hyperliquid/perp/perp.copy';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import { SingleFlight } from '../../utils/singleFlight';
import { logDeduplicator } from '../../utils/logDeduplicator';
import type { Hip3UniverseInput } from '../../types/perps.types';
import { Hip3UniverseService } from '../hip3/hip3-universe.service';
import { inputsHealth, type Health } from './perps.health';
import { buildPerpsRows } from './perps.rows';
import { PerpsReferenceReader, type ReferenceViews } from './perps.reference.reader';
import { PerpsSeriesReader } from './perps.series.reader';
import type { PerpsSource } from '../../contracts/perps/status';
import type { SeriesOpen } from './perps.series';

/** A snapshot is rebuilt at most this often, however many requests come in. */
export const PERPS_SNAPSHOT_MEMO_MS = 2_000;
/** With no copy to build from, the last snapshot is still served (as stale) for this long. */
export const PERPS_SNAPSHOT_KEEP_MS = 10 * 60_000;

/** When a reference copy (caps, categories) was read, and by whom. The snapshot's own `readAt` and status do not include it: the blocks that use the copy do. */
export interface ReferenceInfo {
  readAt: number;
  source: PerpsSource[];
}

/** The rows and every figure of the Perpetuals Overview at one moment, with what says how far to trust them. */
export interface PerpsSnapshot {
  /** Id of this snapshot, growing with every build, so two answers built from the same one can be told. */
  seq: number;
  /**
   * 0 when built; one more each time the status of the same figures was worked
   * out again for a later time (the copies were gone). `seq.rev` names exactly
   * what an answer says, which is what an ETag stands for.
   */
  rev: number;
  /** Epoch ms the backend built it. */
  updatedAt: number;
  /** Epoch ms the oldest input was read upstream; null when unknown (never the build time). */
  readAt: number | null;
  /** Never `unavailable`: with no input there is no snapshot. */
  status: Health['status'];
  reasons: string[];
  perps: PerpsRows;
  /**
   * The HIP-3 universe the rows were built from (null when there was none): the HIP-3 section reads its listed and
   * halted markets and the data indexer's fees from it, so its figures and these rows are one reading, never two
   * reads a few seconds apart.
   */
  universe?: Hip3UniverseInput | null;
  /** Upstream read time of each input, null when absent or unknown. */
  inputs: { nativeAt: number | null; hip3At: number | null };
  /** The caps and categories copies the rows carry, each null when there is none (the cap and category fields are then null). */
  reference: { caps: ReferenceInfo | null; categories: ReferenceInfo | null };
}

/** Where the snapshot reads its two inputs. Both are copies kept by the background loops: neither calls an upstream. */
export interface PerpsSnapshotSources {
  readNative: () => Promise<PerpContextsCopy | null>;
  readHip3: () => Promise<Hip3UniverseInput & { readAt: number | null; liveAt: number | null } | null>;
  /**
   * The opening price and span of each market's hourly line (`chg7d`): a copy the series loops keep, read at most
   * every minute. Absent: no market has a 7 d change.
   */
  readOpens?: () => Promise<ReadonlyMap<string, SeriesOpen> | null>;
  /** The caps and categories copies the reference loops keep (`cap*` and `category` of the rows). Absent: neither exists. */
  readReference?: () => Promise<ReferenceViews>;
  now: () => number;
}

const defaultSources: PerpsSnapshotSources = {
  readNative: readPerpContextsCopy,
  readHip3: () => Hip3UniverseService.getInstance().getUniverse(),
  readOpens: async () => (await PerpsSeriesReader.getInstance().get())?.opens ?? null,
  readReference: () => PerpsReferenceReader.getInstance().get(),
  now: Date.now,
};

/** Failure of one input is not the snapshot's: that input is simply missing. */
async function readOrNull<T>(name: string, read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    logDeduplicator.warn('Perps snapshot: an input could not be read, it is left out', {
      input: name,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * The one snapshot every Perpetuals route is built from: the native contexts
 * (`perp:raw_data`) and the HIP-3 universe, read from the copies the
 * background loops keep, turned into rows and figures once by `buildPerpsRows`.
 *
 * - Never an upstream call: both reads are copies in RAM or Redis.
 * - Built at most every 2 s, whatever the number of requests; concurrent
 *   requests share the build (single flight).
 * - With no copy left to build from (Redis lost both), the last snapshot is
 *   served for up to 10 minutes, its status recomputed from its age, so a
 *   short outage shows as `stale` rather than as an error.
 *
 * The cache service is not used on purpose: a snapshot is about 110 KB, and
 * through Redis every request would read and parse it again. Each process
 * builds its own from the same two copies, so instances agree to within one
 * memo window; `seq` is clock based and grows across restarts and instances.
 */
export class PerpsSnapshotService {
  private static instance: PerpsSnapshotService;

  private held: { snapshot: PerpsSnapshot; builtAt: number; goodAt: number } | null = null;
  private lastSeq = 0;
  private readonly flight = new SingleFlight();

  constructor(private readonly sources: PerpsSnapshotSources = defaultSources) {}

  public static getInstance(): PerpsSnapshotService {
    if (!PerpsSnapshotService.instance) PerpsSnapshotService.instance = new PerpsSnapshotService();
    return PerpsSnapshotService.instance;
  }

  /** The snapshot, or null when there has never been a copy to build one from (or none for 10 minutes). */
  public async get(): Promise<PerpsSnapshot | null> {
    const held = this.held;
    // A clock that went back leaves a negative age: that memo is over too.
    const age = held ? this.sources.now() - held.builtAt : -1;
    if (held && age >= 0 && age < PERPS_SNAPSHOT_MEMO_MS) return held.snapshot;
    return this.flight.run('snapshot', () => this.refresh());
  }

  private async refresh(): Promise<PerpsSnapshot | null> {
    const built = await this.build();
    const now = this.sources.now();
    if (built) {
      this.held = { snapshot: built, builtAt: now, goodAt: now };
      return built;
    }
    const held = this.held;
    if (!held || now - held.goodAt > PERPS_SNAPSHOT_KEEP_MS) {
      this.held = null;
      return null;
    }
    // Same figures and `seq`, a status that follows their age. Tried again after one memo window.
    const health = this.healthOf(held.snapshot.perps, held.snapshot.inputs, now);
    const aged = health ? { ...held.snapshot, ...health, rev: held.snapshot.rev + 1 } : held.snapshot;
    this.held = { snapshot: aged, builtAt: now, goodAt: held.goodAt };
    return aged;
  }

  private async build(): Promise<PerpsSnapshot | null> {
    const { readOpens, readReference } = this.sources;
    const [native, hip3, opens, reference] = await Promise.all([
      readOrNull('native', this.sources.readNative),
      readOrNull('hip3', this.sources.readHip3),
      // Only a 7 d change hangs on it: a failed read leaves those null, it never fails the snapshot.
      readOpens ? readOrNull('series', readOpens) : null,
      // Likewise the cap and category fields.
      readReference ? readOrNull('reference', readReference) : null,
    ]);
    // A universe with no market in it (before its first tour) is no copy.
    const hip3Copy = hip3 && hip3.markets.length > 0 ? hip3 : null;
    const perps = buildPerpsRows({ native: native?.contexts ?? null, hip3: hip3Copy, opens, caps: reference?.caps ?? null, categories: reference?.categories ?? null });

    const now = this.sources.now();
    const inputs = {
      nativeAt: perps.sources.native ? (native?.at ?? null) : null,
      // The live frame feeds the rows; the provider's tour only when no frame came.
      hip3At: perps.sources.hip3 ? (hip3Copy?.liveAt ?? hip3Copy?.readAt ?? null) : null,
    };
    const health = this.healthOf(perps, inputs, now);
    if (!health) return null;
    this.lastSeq = Math.max(this.lastSeq + 1, now);
    const info = (view: { readAt: number; sources: PerpsSource[] } | null | undefined): ReferenceInfo | null =>
      view ? { readAt: view.readAt, source: view.sources } : null;
    return {
      seq: this.lastSeq,
      rev: 0,
      updatedAt: now,
      perps,
      universe: hip3Copy,
      inputs,
      reference: { caps: info(reference?.caps), categories: info(reference?.categories) },
      ...health,
    };
  }

  /** Null when no input is present. */
  private healthOf(perps: PerpsRows, inputs: PerpsSnapshot['inputs'], now: number): Health | null {
    return inputsHealth(
      { present: perps.sources.native, at: inputs.nativeAt },
      { present: perps.sources.hip3, at: inputs.hip3At },
      now
    );
  }
}
