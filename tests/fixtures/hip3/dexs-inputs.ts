import type { Hip3Reference, RegistryCopy } from '../../../src/contracts/hip3/registry';
import type { LimitsCopy } from '../../../src/contracts/perps/reference';
import type { Hip3DexPageInput } from '../../../src/services/hip3/hip3.dex';
import type { Hip3DexsInput } from '../../../src/services/hip3/hip3.dexs';
import { buildHip3Digest } from '../../../src/services/hip3/hip3.digest';
import { buildHip3Reference } from '../../../src/services/hip3/hip3.reference';
import { mergeRegistryPass, parseDelegatorSummary, parsePerpDexStatus, registryWantedOf } from '../../../src/services/hip3/hip3.registry.copy';
import { registrationsViewOf, type RegistrationsView } from '../../../src/services/hip3/hip3.registrations';
import { capsViewOf, mergeLimitsPass, parseDexLimitsWithSizeCap } from '../../../src/services/perps/perps.reference';
import { RECORDED_LIMITS } from '../perps/dex-limits';
import { RECORDED_AT, RECORDED_TOKEN_NAMES, metasView, recordedCapsCopy, recordedSnapshot, type RecordedOptions } from './overview-inputs';
import { RECORDED_DEX_CODES, RECORDED_DEX_STATUS, deployerOf, recordedStakeOf } from './registry-inputs';
import { recordedCopy } from './registrations-inputs';

/**
 * What the DEXs tab and the DEX page are built from, as the recorded reading of 2026-12-07 serves it: the market
 * snapshot through the real service, the caps copy with its roles, the ceilings of 2026-12-06 with their size caps, the
 * registry copy a complete pass would keep, and the registrations digest. Every copy is stamped a few minutes before
 * `RECORDED_AT`, the moment the services see.
 */

const MINUTE = 60_000;

/** The registry copy one complete pass at `at` leaves, through the real parsers and merge. */
export function recordedRegistryCopy(at: number = RECORDED_AT - 5 * MINUTE): RegistryCopy {
  const wanted = registryWantedOf(recordedCapsCopy(at));
  if (!wanted) throw new Error('no wanted');
  const dexes = Object.fromEntries(wanted.dexes.map((dex) => [dex, { readAt: at, ...parsePerpDexStatus(RECORDED_DEX_STATUS[dex]) }]));
  const deployers = Object.fromEntries(RECORDED_DEX_CODES.filter((dex) => dex !== 'mkts').map((dex) => [deployerOf(dex), { readAt: at, ...parseDelegatorSummary(recordedStakeOf(dex)) }]));
  return mergeRegistryPass(null, wanted, { at, dexes, deployers, unread: 0 });
}

/** The ceilings copy a pass over the DEX that have caps leaves, with the size cap. */
export function recordedLimitsWithSizeCap(at: number = RECORDED_AT - 5 * MINUTE): LimitsCopy {
  const caps = recordedCapsCopy(at);
  const wanted = Object.keys(caps.dexes).filter((dex) => Object.keys(caps.dexes[dex].caps).length > 0);
  const read = Object.fromEntries(wanted.map((dex) => [dex, parseDexLimitsWithSizeCap(RECORDED_LIMITS[dex])]));
  return mergeLimitsPass(null, { at, wanted, read, sources: ['hypedexer'] });
}

export interface DexsOptions extends RecordedOptions {
  /** Which copies exist; every one is on unless it says false. `limitsEnabled` is `PERPS_OI_LIMITS_ENABLED`, off unless it says true. */
  registry?: boolean;
  capsCopy?: boolean;
  limits?: boolean;
  limitsEnabled?: boolean;
  registrations?: boolean;
  metas?: boolean;
  tokenNames?: boolean;
  /** A caps copy as the loop kept it before the roles existed. */
  oldCaps?: boolean;
}

/** The reference pieces for the options. */
export function recordedReference(o: DexsOptions = {}): Hip3Reference {
  const { registry = true, capsCopy = true, limits = true, limitsEnabled = true, oldCaps = false, now = RECORDED_AT } = o;
  const caps = capsCopy ? recordedCapsCopy(now - MINUTE) : null;
  if (caps && oldCaps) for (const entry of Object.values(caps.dexes)) for (const key of ['deployer', 'oracleUpdater', 'feeRecipient', 'subDeployers', 'fundingMultipliers', 'fundingInterestRates', 'fundingClamps'] as const) delete entry[key];
  return buildHip3Reference({ registry: registry ? recordedRegistryCopy(now - 5 * MINUTE) : null, caps, limits: limits ? recordedLimitsWithSizeCap(now - 5 * MINUTE) : null, limitsEnabled, now });
}

/** The recorded registrations digest as the loop would keep it. */
export const recordedRegistrations = (readAt: number = RECORDED_AT - MINUTE): RegistrationsView => registrationsViewOf(recordedCopy(readAt));

/** The input of the DEXs tab (and, with a `dex`, of the DEX page) on the recorded reading. */
export async function dexsInput(o: DexsOptions = {}): Promise<Hip3DexsInput & { metas: ReturnType<typeof metasView> | null }> {
  const { now = RECORDED_AT, metas: withMetas = true, tokenNames = true, registrations = true } = o;
  const snapshot = await recordedSnapshot({ categories: true, ...o });
  const metas = withMetas ? metasView(now - 5_000) : null;
  const built = buildHip3Digest({ snapshot, fullNames: capsViewOf(recordedCapsCopy()).fullNames, metas, tokenNames: tokenNames ? RECORDED_TOKEN_NAMES : null });
  return {
    snapshot,
    built,
    metas,
    metasReadAt: metas?.readAt ?? null,
    tokenNamesReadAt: tokenNames ? now - 60_000 : null,
    reference: recordedReference(o),
    registrations: registrations ? recordedRegistrations(now - MINUTE) : null,
    now,
  };
}

export async function dexPageInput(dex: string, o: DexsOptions = {}): Promise<Hip3DexPageInput> {
  return { ...(await dexsInput(o)), dex, events: null, eventsEnabled: true };
}
