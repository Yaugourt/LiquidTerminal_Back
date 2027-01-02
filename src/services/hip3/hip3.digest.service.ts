import { perpMetasSnapshot } from '../perp/perp-metas';
import { SingleFlight } from '../../utils/singleFlight';
import { PerpsReferenceReader } from '../perps/perps.reference.reader';
import type { CapsView } from '../perps/perps.reference';
import { PerpsSnapshotService, type PerpsSnapshot } from '../perps/perps.snapshot.service';
import { Hip3CollateralNames, type SpotTokenNames } from './hip3.collateral';
import { buildHip3Digest, type Hip3DigestBuild } from './hip3.digest';
import { Hip3MetasReader, type Hip3MetasView } from './hip3.metas';

/** What the digest leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis, none calls an upstream. */
export interface Hip3DigestDeps {
  snapshot: () => Promise<PerpsSnapshot | null>;
  /** The caps copy (the full names of the halted DEX); null when there is none. */
  caps: () => Promise<Pick<CapsView, 'fullNames' | 'readAt'> | null>;
  /** The shared `allPerpMetas` copy of this process, peeked at; null when there is none. */
  metas: () => Hip3MetasView | null;
  tokenNames: () => Promise<SpotTokenNames | null>;
}

const metasReader = new Hip3MetasReader(perpMetasSnapshot);

const defaultDeps = (): Hip3DigestDeps => ({
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  caps: async () => (await PerpsReferenceReader.getInstance().get()).caps,
  metas: () => metasReader.read(),
  tokenNames: () => Hip3CollateralNames.getInstance().get(),
});

/** The digest of one market snapshot, with the times of the copies it was completed with. */
export interface Hip3DigestRead {
  snapshot: PerpsSnapshot;
  /** Null when the snapshot holds no HIP-3 universe. */
  built: Hip3DigestBuild | null;
  metasReadAt: number | null;
  /** The `allPerpMetas` view the digest used (margin mode, growth mode and fee scale of each market); null when this process held none. */
  metas: Hip3MetasView | null;
  tokenNamesReadAt: number | null;
  /** Names exactly what the digest was made of: it changes when the snapshot or any copy beside it does. */
  key: string;
}

/**
 * The HIP-3 digest, built once per market snapshot and per version of the copies beside it, and kept for every
 * route of the section. No loop and no read of its own: the snapshot is the Perpetuals one (a copy in RAM, built
 * at most every 2 seconds), the full names are the caps copy the reference loop keeps in Redis, the metas are the
 * copy the HIP-3 universe loop keeps in this process (only peeked at, never fetched) and the spot token names one
 * Redis key read at most every 10 minutes. A request therefore starts no upstream call.
 */
export class Hip3DigestService {
  private static instance: Hip3DigestService;

  private held: Hip3DigestRead | null = null;
  private readonly flight = new SingleFlight();

  constructor(private readonly deps: Hip3DigestDeps = defaultDeps()) {}

  public static getInstance(): Hip3DigestService {
    if (!Hip3DigestService.instance) Hip3DigestService.instance = new Hip3DigestService();
    return Hip3DigestService.instance;
  }

  /** The digest read, or null when there is no market snapshot (nothing to build it from). */
  public async get(): Promise<Hip3DigestRead | null> {
    return this.flight.run('digest', () => this.refresh());
  }

  private async refresh(): Promise<Hip3DigestRead | null> {
    const [snapshot, caps, tokens] = await Promise.all([this.deps.snapshot(), this.deps.caps().catch(() => null), this.deps.tokenNames().catch(() => null)]);
    if (!snapshot) return null;
    const metas = this.deps.metas();
    const key = `${snapshot.seq}.${snapshot.rev}|${caps?.readAt ?? 'none'}|${metas?.readAt ?? 'none'}|${tokens?.readAt ?? 'none'}`;
    if (this.held?.key === key) return this.held;
    const read: Hip3DigestRead = {
      snapshot,
      built: buildHip3Digest({ snapshot, fullNames: caps?.fullNames ?? null, metas, tokenNames: tokens?.names ?? null }),
      metasReadAt: metas?.readAt ?? null,
      metas,
      tokenNamesReadAt: tokens?.readAt ?? null,
      key,
    };
    this.held = read;
    return read;
  }
}
