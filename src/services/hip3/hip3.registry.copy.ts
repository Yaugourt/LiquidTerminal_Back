import { HIP3_REGISTRY_DUE_AFTER_MS } from '../../constants/hip3';
import type { RegistryCopy, RegistryDeployerEntry, RegistryDexEntry } from '../../contracts/hip3/registry';
import type { CapsCopy } from '../../contracts/perps/reference';

/*
 * The registry copy without any I/O: how Hyperliquid's `perpDexStatus` and `delegatorSummary` answers become entries,
 * what a pass has to read, and how a pass is merged into the copy it found. The loop (`hip3.registry.service.ts`) and
 * the reader only call this.
 */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** An amount Hyperliquid writes as a string (`"503044.11257063"`): finite, else null. A number is taken as it is. */
function amountOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * The net deposit of a `perpDexStatus` answer (`{"totalNetDeposit": "1008909440.4190560579"}`, dollars). Every DEX
 * answered this on 2026-12-07, the halted ones too (abcd: `"0.01"`). Throws on anything else, so the entry keeps its
 * older value instead of being written as 0.
 */
export function parsePerpDexStatus(raw: unknown): Pick<RegistryDexEntry, 'netDepositUsd'> {
  const netDeposit = isRecord(raw) ? amountOf(raw.totalNetDeposit) : null;
  if (netDeposit === null) throw new Error('Unexpected perpDexStatus payload');
  return { netDepositUsd: netDeposit };
}

/**
 * The stake of a `delegatorSummary` answer: `delegated`, `undelegated` and `totalPendingWithdrawal` as strings of HYPE,
 * `nPendingWithdrawals` as a count. All four must be there: an empty object, an error body or a missing amount
 * throws and the entry keeps its older value, because a stake that was not read is not a stake of 0. An answer that
 * does carry the four keys at zero is a real 0 (a deployer who staked nothing). Throws on anything else.
 */
export function parseDelegatorSummary(raw: unknown): Omit<RegistryDeployerEntry, 'readAt'> {
  if (!isRecord(raw)) throw new Error('Unexpected delegatorSummary payload');
  const delegated = amountOf(raw.delegated);
  const undelegated = amountOf(raw.undelegated);
  const pending = amountOf(raw.totalPendingWithdrawal);
  const count = raw.nPendingWithdrawals;
  if (delegated === null || undelegated === null || pending === null || typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new Error('Unexpected delegatorSummary payload');
  }
  return { delegatedHype: delegated, undelegatedHype: undelegated, pendingWithdrawalHype: pending, nPendingWithdrawals: count };
}

/** What a pass reads: the DEX of the caps copy, and the distinct deployers of those DEX. */
export interface RegistryWanted {
  dexes: readonly string[];
  deployers: readonly string[];
}

/**
 * The DEX and the distinct deployers a pass wants, from the caps copy (`perpDexs` lists every DEX, the halted ones
 * too): 10 DEX and 9 deployers on 2026-12-07, one address deploying two of them. A copy written before the roles were
 * parsed names no deployer, so only the net deposits are wanted then. Null with no caps copy at all.
 */
export function registryWantedOf(caps: CapsCopy | null): RegistryWanted | null {
  if (!caps) return null;
  const dexes = Object.keys(caps.dexes);
  const deployers = [...new Set(dexes.map((dex) => caps.dexes[dex].deployer).filter((address): address is string => typeof address === 'string' && address !== ''))];
  return { dexes, deployers };
}

/** One call of a pass: the net deposit of a DEX, or the stake of a deployer address. */
export type RegistryTask = { kind: 'dex'; key: string } | { kind: 'deployer'; key: string };

/**
 * The calls a pass makes: every wanted entry that has never been read or was read more than `HIP3_REGISTRY_DUE_AFTER_MS`
 * ago, the oldest first (never read before any), so that a pass the weight gate cuts short leaves the youngest entries
 * unread, not the oldest. A DEX that appeared since the last pass has no entry and is read; one that left is not wanted
 * any more and is dropped by the merge.
 */
export function registryTasks(previous: RegistryCopy | null, wanted: RegistryWanted, now: number): RegistryTask[] {
  const due = (entry: { readAt: number } | undefined): boolean => entry === undefined || now - entry.readAt >= HIP3_REGISTRY_DUE_AFTER_MS;
  const tasks: Array<RegistryTask & { readAt: number }> = [];
  for (const key of wanted.dexes) {
    const entry = previous?.dexes[key];
    if (due(entry)) tasks.push({ kind: 'dex', key, readAt: entry?.readAt ?? Number.NEGATIVE_INFINITY });
  }
  for (const key of wanted.deployers) {
    const entry = previous?.deployers[key];
    if (due(entry)) tasks.push({ kind: 'deployer', key, readAt: entry?.readAt ?? Number.NEGATIVE_INFINITY });
  }
  // A stable sort: entries read at the same moment keep the DEX before the deployers, in the caps copy's order.
  return tasks.sort((a, b) => a.readAt - b.readAt).map(({ kind, key }) => ({ kind, key }));
}

/** What one pass read: the entries it got, stamped with the time of each call, and how many of its calls did not produce one. */
export interface RegistryPass {
  at: number;
  dexes: Readonly<Record<string, RegistryDexEntry>>;
  deployers: Readonly<Record<string, RegistryDeployerEntry>>;
  /** Calls the pass wanted and could not make or read (a failure, the weight gate, a stop after failures in a row). */
  unread: number;
}

/**
 * The copy after a pass. An entry that was read has its own new time; one whose call failed (or was never reached)
 * keeps its previous value with its own older time, so the copy never says an old figure is new; one with no entry at
 * all stays absent (the reader says it was not read, it is never a 0). A DEX the pass no longer wants (it left the caps
 * copy) and a deployer none of the wanted DEX names any more lose their entries.
 */
export function mergeRegistryPass(previous: RegistryCopy | null, wanted: RegistryWanted, pass: RegistryPass): RegistryCopy {
  const dexes: RegistryCopy['dexes'] = {};
  for (const dex of wanted.dexes) {
    const entry = pass.dexes[dex] ?? previous?.dexes[dex];
    if (entry) dexes[dex] = entry;
  }
  const deployers: RegistryCopy['deployers'] = {};
  for (const address of wanted.deployers) {
    const entry = pass.deployers[address] ?? previous?.deployers[address];
    if (entry) deployers[address] = entry;
  }
  return { readAt: pass.at, complete: pass.unread === 0, dexes, deployers };
}
