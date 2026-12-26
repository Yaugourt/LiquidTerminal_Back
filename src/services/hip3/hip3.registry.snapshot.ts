import { PerpsReferenceReader } from '../perps/perps.reference.reader';
import { PerpsSnapshotService } from '../perps/perps.snapshot.service';
import { knownDexes, type KnownDexes } from './hip3.registry';

/**
 * The DEX a request may ask about: those of the HIP-3 universe the market snapshot was built from (a DEX with
 * nothing live included) and those `perpDexs` lists (the caps copy), a DEX with no market yet among them. Both are
 * copies in RAM or Redis, never an upstream call. Null when there is no snapshot yet, so a route answers "warming"
 * instead of 404. `extra` are codes another copy knows (the DEX of the registrations digest: a DEX can register its
 * first market before the universe lists it), added last. Kept apart from `hip3.registry.ts` so that the registry
 * stays a pure module that needs no Redis.
 */
export async function snapshotKnownDexes(extra: Iterable<string> = []): Promise<KnownDexes | null> {
  const snapshot = await PerpsSnapshotService.getInstance().get();
  if (!snapshot) return null;
  const universe = snapshot.universe;
  const caps = (await PerpsReferenceReader.getInstance().get()).caps;
  return knownDexes(universe?.dexes.map((entry) => entry.dex) ?? [], universe?.markets.map((market) => market.dex) ?? [], caps?.fullNames.keys() ?? [], extra);
}
