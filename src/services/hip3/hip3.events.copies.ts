import { HIP3_METAS_STALE_AFTER_MS } from '../../constants/hip3';
import { PERPS_LIMITS_STALE_AFTER_MS } from '../../constants/perps.cache';
import type { Hip3Reference } from '../../contracts/hip3/registry';
import { snapshotUnfitReason } from '../perps/perps.history';
import type { Hip3DigestRead } from './hip3.digest.service';
import { valueOf, type Hip3Reading } from './hip3.events';

/*
 * What the events journal may read of the section's copies, without any I/O. Every copy is held to its own test of
 * being fit, and a copy that fails it contributes NO reading (not a reading of "nothing"): the tracker then compares
 * nothing for those facts, so a copy that is missing, stale or partial can never look like a DEX, a role or a cap that
 * disappeared. The tests are the ones the section's own blocks use (`ok`, `stale`, `unavailable`), applied here as
 * "read it or leave it out".
 */

/** The fee scale of a DEX is the lowest and highest `deployerFeeScale` over its listed markets, the digest's own definition. */
function feeScaleValue(scales: readonly number[]): string | null {
  return scales.length === 0 ? null : valueOf.feeScale(Math.min(...scales), Math.max(...scales));
}

/**
 * The status of each DEX (`active` when it has a live market, `halted` otherwise), from the digest of a whole `ok`
 * market snapshot: one that lacks a source would make every DEX of it look halted.
 */
function statusReadings(read: Hip3DigestRead | null): Hip3Reading[] {
  if (!read?.built || snapshotUnfitReason(read.snapshot) !== null) return [];
  return read.built.digest.dexes.map((entry) => ({ family: 'status' as const, dex: entry.dex.toLowerCase(), value: entry.status }));
}

/**
 * The fee scale and the number of growth-mode markets of each DEX, from the `allPerpMetas` copy of this process when it
 * is not stale, over the markets the universe lists for the DEX. A DEX the copy does not list, or one of whose markets
 * it lacks (growth only), is left out: the count of a part of the markets is not the DEX's.
 */
function metasReadings(read: Hip3DigestRead | null, now: number): Hip3Reading[] {
  const metas = read?.metas;
  const universe = read?.snapshot.universe;
  if (!read?.built || !metas || !universe || now - metas.readAt > HIP3_METAS_STALE_AFTER_MS) return [];
  const listed = new Map<string, string[]>();
  for (const market of universe.markets) {
    const list = listed.get(market.dex);
    if (list) list.push(market.coin);
    else listed.set(market.dex, [market.coin]);
  }
  const readings: Hip3Reading[] = [];
  for (const [dex, ids] of listed) {
    const meta = metas.dexes.get(dex);
    if (!meta) continue;
    const scales = ids.flatMap((id) => {
      const scale = meta.markets.get(id)?.feeScale ?? null;
      return scale === null ? [] : [scale];
    });
    readings.push({ family: 'fee_scale', dex: dex.toLowerCase(), value: feeScaleValue(scales) });
    const known = ids.filter((id) => meta.markets.has(id));
    readings.push({ family: 'growth', dex: dex.toLowerCase(), value: known.length === ids.length ? String(known.filter((id) => meta.markets.get(id)?.growth).length) : null });
  }
  return readings;
}

/**
 * Which DEX `perpDexs` lists and who holds each role, from the caps copy when it is not stale. A role the copy does not
 * carry (it predates the roles, or Hyperliquid names nobody) is no reading: a role going back to nobody is not journalled.
 */
function capsReadings(reference: Hip3Reference): Hip3Reading[] {
  const caps = reference.caps;
  if (caps.data === null || caps.status === 'stale' || caps.status === 'unavailable') return [];
  return Object.entries(caps.data.dexes).flatMap(([code, entry]) => {
    const dex = code.toLowerCase();
    return [
      { family: 'listed' as const, dex, value: 'listed' },
      { family: 'deployer' as const, dex, value: entry.deployer === null ? null : valueOf.address(entry.deployer) },
      { family: 'oracle_updater' as const, dex, value: entry.oracleUpdater === null ? null : valueOf.address(entry.oracleUpdater) },
      { family: 'fee_recipient' as const, dex, value: entry.feeRecipient === null ? null : valueOf.address(entry.feeRecipient) },
      { family: 'sub_deployers' as const, dex, value: entry.subDeployers === null ? null : valueOf.subDeployers(entry.subDeployers) },
    ];
  });
}

/** The total open interest ceiling of each DEX, from the entries of the limits copy that were read recently (the copy exists only while the ceilings are switched on). */
function limitsReadings(reference: Hip3Reference, now: number): Hip3Reading[] {
  const limits = reference.limits.data;
  if (limits === null) return [];
  return Object.entries(limits.dexes).flatMap(([dex, entry]) =>
    now - entry.readAt > PERPS_LIMITS_STALE_AFTER_MS ? [] : [{ family: 'cap' as const, dex: dex.toLowerCase(), value: valueOf.whole(entry.totalOiCapUsd) }]
  );
}

/**
 * The delegated stake and the pending withdrawals of the deployer of each DEX, from the entries of the registry copy
 * that are not stale, through the deployer the caps copy names for the DEX (so the caps copy must be fit too). One
 * deployer can hold several DEX: each gets the reading.
 */
function stakeReadings(reference: Hip3Reference): Hip3Reading[] {
  const caps = reference.caps;
  const registry = reference.registry.data;
  if (caps.data === null || caps.status === 'stale' || caps.status === 'unavailable' || registry === null) return [];
  const stakes = new Map(Object.entries(registry.deployers).map(([address, entry]) => [address.toLowerCase(), entry]));
  return Object.entries(caps.data.dexes).flatMap(([code, entry]) => {
    const stake = entry.deployer === null ? undefined : stakes.get(entry.deployer.toLowerCase());
    if (!stake || stake.stale) return [];
    const dex = code.toLowerCase();
    return [
      { family: 'stake' as const, dex, value: valueOf.whole(stake.delegatedHype) },
      { family: 'withdrawal' as const, dex, value: valueOf.pending(stake.pendingWithdrawalHype) },
    ];
  });
}

/** Every reading the fit copies give at `now`; the facts of a copy that is not fit are absent, not empty. A reading with no value is dropped. */
export function readingsOf(read: Hip3DigestRead | null, reference: Hip3Reference, now: number): Hip3Reading[] {
  return [...statusReadings(read), ...metasReadings(read, now), ...capsReadings(reference), ...limitsReadings(reference, now), ...stakeReadings(reference)].filter((reading) => reading.value !== null);
}
