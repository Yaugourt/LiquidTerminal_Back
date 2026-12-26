import { HIP4_PERMISSIONS } from '../../constants/hip4';
import type { Hip4DeployerDelegations } from '../../contracts/hip4/deployer';
import type { Hip4Delegation, Hip4Deployer } from '../../contracts/hip4/markets';

/*
 * What the registry's deployers delegated, in both shapes the pages use: per permission (how many addresses hold it,
 * and which) and per address (which of the permissions it holds). Pure: no I/O.
 */

const KNOWN: readonly string[] = HIP4_PERMISSIONS;

/** The permission columns of some deployers: the five known ones in the pages' order, then any other a deployer lists, by name. */
export function permissionColumns(entries: readonly Hip4Deployer[]): string[] {
  const others = new Set<string>();
  for (const entry of entries) for (const { permission } of entry.delegations ?? []) if (!KNOWN.includes(permission)) others.add(permission);
  return [...HIP4_PERMISSIONS, ...[...others].sort()];
}

/** One deployer's delegations, laid out for the given columns. */
export interface DelegationShape extends Hip4DeployerDelegations {
  /** Distinct addresses that hold at least one permission. */
  distinct: number;
  /** Addresses that hold all five known permissions. */
  holdingAll: number;
}

/** The two shapes of one deployer's delegations. A permission nobody holds is an empty list (a fact), not a missing one. */
export function delegationShape(delegations: readonly Hip4Delegation[], columns: readonly string[]): DelegationShape {
  const held = new Map(delegations.map((entry) => [entry.permission, new Set(entry.holders)]));
  const byPermission = columns.map((permission) => ({ permission, holders: [...(held.get(permission) ?? [])].sort() }));
  const addresses = [...new Set(byPermission.flatMap((entry) => entry.holders))].sort().map((address) => ({
    address,
    permissions: Object.fromEntries(columns.map((permission) => [permission, held.get(permission)?.has(address) ?? false])),
  }));
  const holdingAll = addresses.filter((entry) => HIP4_PERMISSIONS.every((permission) => entry.permissions[permission])).length;
  return { permissions: [...columns], addresses, byPermission, distinct: addresses.length, holdingAll };
}

/** Delegated addresses over all the registry's entries, and how they overlap with each other and with the deployers' own addresses. */
export interface DelegatedAddressStats {
  distinct: number;
  /** Addresses that more than one deployer delegated a permission to. */
  sharedAcrossDeployers: number;
  /** Delegated addresses that are the address of a deployer of the registry. */
  equalToADeployerAddress: number;
}

/** The overlap figures; null when one entry's delegations are not known (a count over the others would be a lower bound, not a figure). */
export function delegatedAddressStats(entries: readonly Hip4Deployer[]): DelegatedAddressStats | null {
  const delegators = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (!entry.delegations) return null;
    for (const { holders } of entry.delegations) {
      for (const address of holders) delegators.set(address, (delegators.get(address) ?? new Set()).add(entry.venue.toLowerCase()));
    }
  }
  const own = new Set(entries.map((entry) => entry.address.toLowerCase()));
  const addresses = [...delegators.keys()];
  return {
    distinct: addresses.length,
    sharedAcrossDeployers: addresses.filter((address) => (delegators.get(address)?.size ?? 0) > 1).length,
    equalToADeployerAddress: addresses.filter((address) => own.has(address)).length,
  };
}
