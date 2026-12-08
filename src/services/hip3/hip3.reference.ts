import { HIP3_REGISTRY_STALE_AFTER_MS } from '../../constants/hip3';
import { PERPS_CAPS_STALE_AFTER_MS, PERPS_LIMITS_STALE_AFTER_MS } from '../../constants/perps.cache';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Hip3CapsPiece, Hip3LimitsPiece, Hip3Reference, Hip3RegistryPiece, RegistryCopy } from '../../contracts/hip3/registry';
import type { Block } from '../../contracts/perps/overview';
import type { CapsCopy, LimitsCopy, ReferenceSource } from '../../contracts/perps/reference';
import { PERPS_REASON, type PerpsStatus } from '../../contracts/perps/status';
import { ageStatus, limitsViewOf } from '../perps/perps.reference';
import { registryWantedOf } from './hip3.registry.copy';

/*
 * The reference pieces of the DEXs tab and the DEX page, without I/O: the registry copy, the caps copy with its roles
 * and funding fields and the limits copy with its size cap, each turned into a block with a status, a read time and the
 * reasons it is not `ok`. A figure nobody read is null, never 0, and says why.
 */

const ORDER: Record<PerpsStatus, number> = { ok: 0, stale: 1, partial: 2, unavailable: 3 };

/** The worse of two statuses. */
const worse = (a: PerpsStatus, b: PerpsStatus): PerpsStatus => (ORDER[a] >= ORDER[b] ? a : b);

function unavailable<T>(reason: string): Block<T> {
  return { status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null };
}

/**
 * The registry piece: every entry with its own read time and whether that time is past the stale limit. `partial`
 * when a DEX the caps copy lists has no net deposit yet or a deployer it names has no stake yet (and when the caps copy
 * names no deployer at all because it predates the roles); `stale` when the oldest entry is past the limit.
 */
export function registryBlock(registry: RegistryCopy | null, caps: CapsCopy | null, now: number): Block<Hip3RegistryPiece> {
  if (!registry) return unavailable(HIP3_REASON.REGISTRY_NO_COPY);
  const dexes: Hip3RegistryPiece['dexes'] = {};
  for (const [dex, entry] of Object.entries(registry.dexes)) dexes[dex] = { ...entry, stale: ageStatus(entry.readAt, now, HIP3_REGISTRY_STALE_AFTER_MS) === 'stale' };
  const deployers: Hip3RegistryPiece['deployers'] = {};
  for (const [address, entry] of Object.entries(registry.deployers)) deployers[address] = { ...entry, stale: ageStatus(entry.readAt, now, HIP3_REGISTRY_STALE_AFTER_MS) === 'stale' };

  const times = [...Object.values(dexes), ...Object.values(deployers)].map((entry) => entry.readAt);
  const readAt = times.length > 0 ? Math.min(...times) : registry.readAt;
  const reasons: string[] = [];
  let status: PerpsStatus = ageStatus(readAt, now, HIP3_REGISTRY_STALE_AFTER_MS);
  if (status === 'stale') reasons.push(HIP3_REASON.REGISTRY_STALE);

  const wanted = registryWantedOf(caps);
  if (wanted) {
    if (wanted.dexes.some((dex) => !(dex in dexes))) reasons.push(HIP3_REASON.STATUS_NOT_READ);
    // A DEX of a caps copy without roles has no deployer to ask for: its stake is not read either.
    const noDeployer = Object.values(caps?.dexes ?? {}).some((entry) => typeof entry.deployer !== 'string');
    if (noDeployer || wanted.deployers.some((address) => !(address in deployers))) reasons.push(HIP3_REASON.STAKE_NOT_READ);
    if (reasons.includes(HIP3_REASON.STATUS_NOT_READ) || reasons.includes(HIP3_REASON.STAKE_NOT_READ)) status = worse(status, 'partial');
  }
  // An entry with no `source` is Hyperliquid's own answer (a copy written before the relay, or a fallback read).
  const sources = new Set<ReferenceSource>([...Object.values(dexes), ...Object.values(deployers)].map((entry) => entry.source ?? 'hyperliquid'));
  const source = (['hypedexer', 'hyperliquid'] as const).filter((name) => sources.has(name));
  return { status, readAt, source: source.length > 0 ? source : ['hyperliquid'], reasons, data: { dexes, deployers } };
}

/**
 * The caps piece: for each DEX its roles, sub-deployers and funding fields, null where the copy predates them
 * (`partial`, `HIP3_ROLES_NOT_READ`). The caps copy is the Perpetuals one: `unavailable` with its own reason when there
 * is none, `stale` past three of its passes.
 */
export function capsBlock(caps: CapsCopy | null, now: number): Block<Hip3CapsPiece> {
  if (!caps) return unavailable(PERPS_REASON.CAPS_NO_COPY);
  const dexes: Hip3CapsPiece['dexes'] = {};
  let rolesMissing = false;
  for (const [dex, entry] of Object.entries(caps.dexes)) {
    if (entry.deployer === undefined) rolesMissing = true;
    dexes[dex] = {
      fullName: entry.fullName,
      deployer: entry.deployer ?? null,
      oracleUpdater: entry.oracleUpdater ?? null,
      feeRecipient: entry.feeRecipient ?? null,
      subDeployers: entry.subDeployers ?? null,
      fundingMultipliers: entry.fundingMultipliers ?? null,
      fundingInterestRates: entry.fundingInterestRates ?? null,
      fundingClamps: entry.fundingClamps ?? null,
      marketsWithCap: Object.keys(entry.caps).length,
    };
  }
  const reasons: string[] = [];
  let status: PerpsStatus = ageStatus(caps.capsReadAt, now, PERPS_CAPS_STALE_AFTER_MS);
  if (status === 'stale') reasons.push(PERPS_REASON.CAPS_STALE);
  if (rolesMissing) {
    reasons.push(HIP3_REASON.ROLES_NOT_READ);
    status = worse(status, 'partial');
  }
  return { status, readAt: caps.capsReadAt, source: [...caps.sources], reasons, data: { dexes } };
}

/**
 * The limits piece: the ceilings and the size cap of each DEX with its own read time. With the ceilings switched off
 * and no copy it is `unavailable` with `HIP3_LIMITS_OFF`; with no copy and the switch on, with the Perpetuals reason
 * (the loop has not run yet). `partial` when a DEX that has caps has no ceiling, or a ceiling has no size cap (a copy
 * from before the field); `stale` past three of its passes, or once the switch is off and the loop no longer renews it.
 */
export function limitsBlock(limits: LimitsCopy | null, limitsEnabled: boolean, now: number): Block<Hip3LimitsPiece> {
  if (!limits) return unavailable(limitsEnabled ? PERPS_REASON.OI_LIMITS_NOT_READ : HIP3_REASON.LIMITS_OFF);
  const view = limitsViewOf(limits);
  const dexes: Hip3LimitsPiece['dexes'] = {};
  let sizeCapMissing = false;
  for (const [dex, entry] of Object.entries(limits.dexes)) {
    if (entry.szCapPerPerp === undefined) sizeCapMissing = true;
    dexes[dex] = {
      readAt: entry.readAt,
      totalOiCapUsd: entry.totalOiCapUsd,
      maxTransferUsd: entry.maxTransferUsd,
      marketsWithCap: entry.marketsWithCap,
      szCapPerPerp: entry.szCapPerPerp ?? null,
    };
  }
  const reasons: string[] = [];
  let status: PerpsStatus = ageStatus(view.readAt, now, PERPS_LIMITS_STALE_AFTER_MS);
  if (status === 'stale') reasons.push(PERPS_REASON.OI_LIMITS_STALE);
  if (!limitsEnabled) {
    // Nobody renews the copy any more: what is held is served with its age, never as current.
    reasons.push(HIP3_REASON.LIMITS_OFF);
    status = worse(status, 'stale');
  }
  if (view.missing.length > 0) {
    reasons.push(PERPS_REASON.OI_LIMITS_DEX_MISSING);
    status = worse(status, 'partial');
  }
  if (sizeCapMissing) {
    reasons.push(HIP3_REASON.SIZE_CAP_NOT_READ);
    status = worse(status, 'partial');
  }
  return { status, readAt: view.readAt, source: [...view.sources], reasons, data: { dexes, missing: [...view.missing] } };
}

/** The three pieces from the three copies (each null when there is none), at `now`. */
export function buildHip3Reference(inputs: { registry: RegistryCopy | null; caps: CapsCopy | null; limits: LimitsCopy | null; limitsEnabled: boolean; now: number }): Hip3Reference {
  return {
    registry: registryBlock(inputs.registry, inputs.caps, inputs.now),
    caps: capsBlock(inputs.caps, inputs.now),
    limits: limitsBlock(inputs.limits, inputs.limitsEnabled, inputs.now),
  };
}

/**
 * What a cached answer built from the pieces must be keyed by: the pieces' statuses and read times, and the read time
 * of every entry (the registry copy's oldest entry can stay the same for a whole pass while others are renewed, so
 * its minimum alone would keep a stale net deposit or stake for minutes). A number, not a copy of the data.
 */
export function referenceKey(reference: Hip3Reference): string {
  const sum = (times: Array<{ readAt: number }>): number => times.reduce((total, entry) => total + entry.readAt, 0);
  const registry = reference.registry.data;
  const limits = reference.limits.data;
  return [
    `${reference.registry.status}.${reference.registry.readAt}.${registry ? sum([...Object.values(registry.dexes), ...Object.values(registry.deployers)]) : 'none'}`,
    `${reference.caps.status}.${reference.caps.readAt}`,
    `${reference.limits.status}.${reference.limits.readAt}.${limits ? sum(Object.values(limits.dexes)) : 'none'}`,
  ].join('|');
}
