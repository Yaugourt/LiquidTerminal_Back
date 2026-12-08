import fixture from './registry-2026-12-07.json';
import type { CapsCopy } from '../../../src/contracts/perps/reference';
import { mergeCapsPass, parsePerpDexs } from '../../../src/services/perps/perps.reference';

/**
 * What the DEX registry reads, as Hyperliquid answered on 2026-12-07 (the real answers, `registry-2026-12-07.json`):
 * `perpDexs` (10 DEX, 9 distinct deployers: km and mkts share one), `perpDexStatus` of each DEX and `delegatorSummary`
 * of each deployer. The orchestrator's recorded files are `sections/hip-3/data/raw/{perpDexs,dexStatus_*,dexs_stake_*}.json`.
 */

const f = fixture as unknown as {
  perpDexs: unknown[];
  perpDexStatus: Record<string, unknown>;
  delegatorSummary: Record<string, unknown>;
};

/** `perpDexs` unchanged: slot 0 is null, then the ten DEX with their roles, caps and funding fields. */
export const RECORDED_PERP_DEXS: unknown[] = f.perpDexs;
/** `perpDexStatus` of each DEX, unchanged, by DEX code. */
export const RECORDED_DEX_STATUS: Record<string, unknown> = f.perpDexStatus;
/** `delegatorSummary` of each deployer, unchanged, by the DEX it was read for (`km` stands for `km` and `mkts`). */
export const RECORDED_DELEGATOR_SUMMARY: Record<string, unknown> = f.delegatorSummary;

/** The ten DEX codes of the recording, in the order `perpDexs` lists them. */
export const RECORDED_DEX_CODES: string[] = (RECORDED_PERP_DEXS.filter((entry) => entry !== null) as Array<{ name: string }>).map((entry) => entry.name);

/** The moment the recorded pass is served as of (the other HIP-3 fixtures stamp one reading at 03:35 UTC). */
export const REGISTRY_AT = Date.UTC(2026, 11, 7, 3, 35, 0);

/** The deployer address of a recorded DEX. */
export function deployerOf(dex: string): string {
  const entry = (RECORDED_PERP_DEXS as Array<{ name: string; deployer: string } | null>).find((candidate) => candidate?.name === dex);
  if (!entry) throw new Error(`no recorded DEX ${dex}`);
  return entry.deployer;
}

/** The answer `delegatorSummary` gave for the deployer of `dex` (mkts shares km's). */
export function recordedStakeOf(dex: string): unknown {
  return RECORDED_DELEGATOR_SUMMARY[dex === 'mkts' ? 'km' : dex];
}

/** The caps copy the caps loop would keep after reading the recorded `perpDexs` (the at-cap lists are not part of this unit). */
export function capsCopyWithRoles(readAt: number = REGISTRY_AT - 60_000): CapsCopy {
  return mergeCapsPass(null, { at: readAt, dexes: parsePerpDexs(RECORDED_PERP_DEXS), atCap: {}, sources: ['hyperliquid'] });
}
