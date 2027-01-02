import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Hip3AddressRole, Hip3DexRolesView, Hip3DexsAddresses, Hip3Role, Hip3RoleHolder, Hip3SubDeployerHolder } from '../../contracts/hip3/dexs';
import type { Hip3CapsPiece } from '../../contracts/hip3/registry';
import type { Block } from '../../contracts/perps/overview';
import { missingPart, type Part } from '../perps/perps.overview';
import { partOf } from './hip3.parts';

/*
 * Who holds which role on which DEX, from the caps piece (`perpDexs`: deployer, fee recipient, oracle updater and the
 * sub-deployer permissions). Pure. An address is the same address whatever its case, so every comparison goes through
 * its lower-case form, while the address returned is the first spelling met (the chain writes them in lower case).
 */

/** One role of one address on one DEX. */
interface Held extends Hip3AddressRole {
  address: string;
}

/** The roles of a registry, by address. */
export interface RoleIndex {
  /** By lower-case address, the roles in the order of the DEX codes then the role order. */
  byAddress: ReadonlyMap<string, { address: string; roles: Held[] }>;
  /** The DEX codes of the piece, sorted. */
  dexes: readonly string[];
}

const ROLE_ORDER: Record<Hip3Role, number> = { deployer: 0, feeRecipient: 1, oracleUpdater: 2, subDeployer: 3 };

/**
 * The caps piece as an input that needs the roles: `unavailable` when there is no piece, and also when the copy predates
 * the roles (a role read as null there would say "nobody holds it", which was not read).
 */
export function rolesPart(caps: Block<Hip3CapsPiece>): Part {
  if (caps.status === 'unavailable') return partOf(caps);
  if (caps.reasons.includes(HIP3_REASON.ROLES_NOT_READ)) return missingPart(HIP3_REASON.ROLES_NOT_READ);
  return partOf(caps);
}

/** Every role of every DEX, indexed by address. */
export function indexRoles(caps: Hip3CapsPiece): RoleIndex {
  const byAddress = new Map<string, { address: string; roles: Held[] }>();
  const add = (address: string, held: Omit<Held, 'address'>): void => {
    const key = address.toLowerCase();
    const entry = byAddress.get(key) ?? { address, roles: [] };
    entry.roles.push({ address: entry.address, ...held });
    byAddress.set(key, entry);
  };
  const dexes = Object.keys(caps.dexes).sort();
  for (const dex of dexes) {
    const entry = caps.dexes[dex];
    for (const role of ['deployer', 'feeRecipient', 'oracleUpdater'] as const) {
      const address = entry[role];
      if (address !== null) add(address, { dex, role, permissions: [] });
    }
    // An address has one entry per DEX with every permission it was given there.
    const permissions = new Map<string, { address: string; list: string[] }>();
    for (const grant of entry.subDeployers ?? []) {
      for (const address of grant.addresses) {
        const held = permissions.get(address.toLowerCase()) ?? { address, list: [] };
        if (!held.list.includes(grant.permission)) held.list.push(grant.permission);
        permissions.set(address.toLowerCase(), held);
      }
    }
    for (const { address, list } of permissions.values()) add(address, { dex, role: 'subDeployer', permissions: list });
  }
  for (const entry of byAddress.values()) entry.roles.sort((a, b) => (a.dex < b.dex ? -1 : a.dex > b.dex ? 1 : 0) || ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  return { byAddress, dexes };
}

const distinct = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** The addresses that serve two or more DEX in any role, the most shared first, ties by address. */
export function sharedAddresses(index: RoleIndex): Hip3DexsAddresses {
  const rows = [...index.byAddress.values()]
    .map(({ address, roles }) => ({ address, dexes: distinct(roles.map((role) => role.dex)), roles: roles.map(({ dex, role, permissions }) => ({ dex, role, permissions })) }))
    .filter((row) => row.dexes.length >= 2)
    .sort((a, b) => b.dexes.length - a.dexes.length || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  return { distinct: index.byAddress.size, rows };
}

/** The deployer addresses, each with the DEX it deploys (an address that deploys several DEX is one entry). */
export function deployerAddresses(caps: Hip3CapsPiece): Array<{ address: string; dexes: string[] }> {
  const byAddress = new Map<string, { address: string; dexes: string[] }>();
  for (const dex of Object.keys(caps.dexes).sort()) {
    const address = caps.dexes[dex].deployer;
    if (address === null) continue;
    const entry = byAddress.get(address.toLowerCase()) ?? { address, dexes: [] };
    entry.dexes.push(dex);
    byAddress.set(address.toLowerCase(), entry);
  }
  return [...byAddress.values()];
}

/** The other DEX an address holds a role on. */
function alsoOn(index: RoleIndex, address: string, dex: string): string[] {
  const roles = index.byAddress.get(address.toLowerCase())?.roles ?? [];
  return distinct(roles.filter((role) => role.dex !== dex).map((role) => role.dex));
}

/** The roles of one DEX with, for each address, the other DEX it serves. Null when the piece does not list the DEX. */
export function rolesOfDex(caps: Hip3CapsPiece, index: RoleIndex, dex: string): Hip3DexRolesView | null {
  const entry = caps.dexes[dex];
  if (!entry) return null;
  const holder = (address: string | null): Hip3RoleHolder | null => (address === null ? null : { address, alsoOn: alsoOn(index, address, dex) });
  const subDeployers: Hip3SubDeployerHolder[] = [];
  for (const held of index.byAddress.values()) {
    const mine = held.roles.find((role) => role.dex === dex && role.role === 'subDeployer');
    if (mine) subDeployers.push({ address: held.address, permissions: mine.permissions, alsoOn: alsoOn(index, held.address, dex) });
  }
  subDeployers.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  return { deployer: holder(entry.deployer), feeRecipient: holder(entry.feeRecipient), oracleUpdater: holder(entry.oracleUpdater), subDeployers };
}
