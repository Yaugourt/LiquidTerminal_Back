import { type KnownMarkets, knownMarkets, marketRegistry } from './perps.registry';
import { PerpsSnapshotService } from './perps.snapshot.service';

/**
 * The markets a history route may be asked about: those of the current market snapshot (a copy in RAM or Redis,
 * never an upstream call). Null when there is no snapshot yet, so a route answers "warming" instead of 404.
 * Kept apart from `perps.registry.ts` so that the registry stays a pure module that needs no Redis to load.
 */
export async function snapshotKnownMarkets(): Promise<KnownMarkets | null> {
  const snapshot = await PerpsSnapshotService.getInstance().get();
  return snapshot ? knownMarkets(marketRegistry(snapshot), []) : null;
}
