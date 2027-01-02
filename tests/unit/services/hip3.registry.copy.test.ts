/**
 * The registry copy without I/O: the two parsers on the real answers of 2026-12-07 (net deposit of 10 DEX, stake of 9
 * deployers), what a pass has to read, and how a pass is merged into the copy it found (a failed entry keeps its older
 * value and its own date, a DEX that left is dropped, one that appeared is added).
 */
import { registryCopySchema, type RegistryCopy } from '../../../src/contracts/hip3/registry';
import { isRetryPass, mergeRegistryPass, parseDelegatorSummary, parsePerpDexStatus, registryRetryAfterMs, registryTasks, registryWantedOf } from '../../../src/services/hip3/hip3.registry.copy';
import {
  RECORDED_DELEGATOR_SUMMARY,
  RECORDED_DEX_CODES,
  RECORDED_DEX_STATUS,
  REGISTRY_AT,
  capsCopyWithRoles,
  deployerOf,
  recordedStakeOf,
} from '../../fixtures/hip3/registry-inputs';

describe('parsePerpDexStatus', () => {
  it('reads the net deposit of every recorded DEX as dollars, the halted ones included', () => {
    expect(RECORDED_DEX_CODES.map((dex) => parsePerpDexStatus(RECORDED_DEX_STATUS[dex]).netDepositUsd)).toEqual([
      1008909440.419056, 5635.414695, 2966.390259, 25145.691579, 23324.485275, 0.01, 96927.874974, 8312641.533921, 693876.682319, 46787688.243322,
    ]);
  });

  it('keeps the answer of a DEX that is nearly empty as it is (abcd: 0.01), not as 0', () => {
    expect(parsePerpDexStatus({ totalNetDeposit: '0.01' })).toEqual({ netDepositUsd: 0.01 });
  });

  it('reads a real zero, and a negative figure, as the number it is', () => {
    expect(parsePerpDexStatus({ totalNetDeposit: '0.0' })).toEqual({ netDepositUsd: 0 });
    expect(parsePerpDexStatus({ totalNetDeposit: '-12.5' })).toEqual({ netDepositUsd: -12.5 });
  });

  it('throws on anything that is not the answer, so the entry keeps its older value and is never written as 0', () => {
    for (const bad of [null, undefined, [], 'x', {}, { totalNetDeposit: null }, { totalNetDeposit: '' }, { totalNetDeposit: 'abc' }, { error: 'Unknown dex' }]) {
      expect(() => parsePerpDexStatus(bad)).toThrow('perpDexStatus');
    }
  });
});

describe('parseDelegatorSummary', () => {
  it('reads the stake of every recorded deployer: strings of HYPE become numbers, the count stays a count', () => {
    expect(parseDelegatorSummary(RECORDED_DELEGATOR_SUMMARY.xyz)).toEqual({ delegatedHype: 503044.11257063, undelegatedHype: 0, pendingWithdrawalHype: 0, nPendingWithdrawals: 0 });
    expect(parseDelegatorSummary(RECORDED_DELEGATOR_SUMMARY.vntl)).toEqual({ delegatedHype: 3662.23696673, undelegatedHype: 0, pendingWithdrawalHype: 123.09731371, nPendingWithdrawals: 4 });
    expect(parseDelegatorSummary(RECORDED_DELEGATOR_SUMMARY.cash)).toEqual({ delegatedHype: 0.0375142, undelegatedHype: 0.101, pendingWithdrawalHype: 0, nPendingWithdrawals: 0 });
  });

  it('reads all nine recorded answers', () => {
    expect(Object.keys(RECORDED_DELEGATOR_SUMMARY)).toHaveLength(9);
    for (const answer of Object.values(RECORDED_DELEGATOR_SUMMARY)) expect(parseDelegatorSummary(answer).delegatedHype).toBeGreaterThan(0);
  });

  it('reads a deployer with no stake at all as 0 when the answer carries its four keys at zero (a real zero)', () => {
    expect(parseDelegatorSummary({ delegated: '0.0', undelegated: '0.0', totalPendingWithdrawal: '0.0', nPendingWithdrawals: 0 })).toEqual({
      delegatedHype: 0,
      undelegatedHype: 0,
      pendingWithdrawalHype: 0,
      nPendingWithdrawals: 0,
    });
  });

  it('does NOT read an empty object, an error or a missing amount as a stake of 0: it throws, the entry keeps its older value', () => {
    // What Hyperliquid answers for an address with no staking history was not recorded; none of these is guessed as 0.
    const full = { delegated: '1.0', undelegated: '0.0', totalPendingWithdrawal: '0.0', nPendingWithdrawals: 0 };
    const without = (key: string): unknown => Object.fromEntries(Object.entries(full).filter(([k]) => k !== key));
    for (const bad of [null, [], 'x', {}, { error: 'no such user' }, without('delegated'), without('undelegated'), without('totalPendingWithdrawal'), without('nPendingWithdrawals')]) {
      expect(() => parseDelegatorSummary(bad)).toThrow('delegatorSummary');
    }
    for (const bad of [{ ...full, delegated: 'abc' }, { ...full, nPendingWithdrawals: '4' }, { ...full, nPendingWithdrawals: 1.5 }, { ...full, nPendingWithdrawals: -1 }]) {
      expect(() => parseDelegatorSummary(bad)).toThrow('delegatorSummary');
    }
  });
});

describe('registryWantedOf', () => {
  it('wants the 10 DEX of the recorded caps copy and 9 distinct deployers (km and mkts share one address)', () => {
    const wanted = registryWantedOf(capsCopyWithRoles());
    expect(wanted?.dexes).toEqual(RECORDED_DEX_CODES);
    expect(wanted?.deployers).toHaveLength(9);
    expect(new Set(wanted?.deployers).size).toBe(9);
    expect(deployerOf('km')).toBe(deployerOf('mkts'));
    expect(wanted?.deployers.filter((address) => address === deployerOf('km'))).toHaveLength(1);
  });

  it('keeps a deployer address whole', () => {
    expect(registryWantedOf(capsCopyWithRoles())?.deployers).toContain('0x88806a71d74ad0a510b350545c9ae490912f0888');
  });

  it('wants no deployer from a caps copy written before the roles existed, and nothing from no copy', () => {
    const old = { capsReadAt: 1, dexes: { xyz: { fullName: 'XYZ', caps: {} }, flx: { fullName: 'Felix', caps: {} } }, atCap: {}, sources: ['hypedexer' as const] };
    expect(registryWantedOf(old)).toEqual({ dexes: ['xyz', 'flx'], deployers: [] });
    expect(registryWantedOf(null)).toBeNull();
  });
});

/** A copy as one complete pass at `at` would leave it, from the recorded answers. */
function recordedCopy(at: number = REGISTRY_AT): RegistryCopy {
  const wanted = registryWantedOf(capsCopyWithRoles());
  if (!wanted) throw new Error('no wanted');
  const dexes = Object.fromEntries(wanted.dexes.map((dex) => [dex, { readAt: at, ...parsePerpDexStatus(RECORDED_DEX_STATUS[dex]) }]));
  const deployers = Object.fromEntries(
    RECORDED_DEX_CODES.filter((dex) => dex !== 'mkts').map((dex) => [deployerOf(dex), { readAt: at, ...parseDelegatorSummary(recordedStakeOf(dex)) }])
  );
  return { readAt: at, complete: true, dexes, deployers };
}

describe('registryTasks', () => {
  const wanted = registryWantedOf(capsCopyWithRoles()) ?? { dexes: [], deployers: [] };

  it('is the 19 calls of a first pass: 10 DEX, then 9 deployers, in the caps copy order', () => {
    const tasks = registryTasks(null, wanted, REGISTRY_AT);
    expect(tasks).toHaveLength(19);
    expect(tasks.slice(0, 10).map((task) => `${task.kind}:${task.key}`)).toEqual(RECORDED_DEX_CODES.map((dex) => `dex:${dex}`));
    expect(tasks.slice(10).every((task) => task.kind === 'deployer')).toBe(true);
  });

  it('is the whole list again an hour later, whichever of the first pass\'s minutes each entry was read in', () => {
    // The entries of a pass are read minutes apart: at the next pass, an hour after its start, the last ones are younger.
    const previous = recordedCopy(REGISTRY_AT);
    previous.dexes.io = { ...previous.dexes.io, readAt: REGISTRY_AT + 6 * 60_000 };
    expect(registryTasks(previous, wanted, REGISTRY_AT + 3_600_000)).toHaveLength(19);
  });

  it('is empty right after a complete pass', () => {
    expect(registryTasks(recordedCopy(), wanted, REGISTRY_AT + 5 * 60_000)).toEqual([]);
  });

  it('is only the entries the cycle has not read when the copy is incomplete and its cycle began less than an hour ago, oldest first, never read before any', () => {
    const previous = recordedCopy(REGISTRY_AT);
    previous.complete = false;
    delete previous.dexes.vntl;
    previous.dexes.xyz = { ...previous.dexes.xyz, readAt: REGISTRY_AT - 3_600_000 };
    previous.deployers[deployerOf('hyna')] = { ...previous.deployers[deployerOf('hyna')], readAt: REGISTRY_AT - 7_200_000 };
    const tasks = registryTasks(previous, wanted, REGISTRY_AT + 28 * 60_000);
    expect(tasks.map((task) => `${task.kind}:${task.key}`)).toEqual(['dex:vntl', `deployer:${deployerOf('hyna')}`, 'dex:xyz']);
  });

  it('does not read again, in a retry, the entries a long pass read at its start, however old they are by then', () => {
    const previous = recordedCopy(REGISTRY_AT);
    previous.complete = false;
    delete previous.dexes.io;
    // Read at the very start of a pass that was cut after 45 minutes: 55 minutes old at the retry, still this cycle's.
    expect(registryTasks(previous, wanted, REGISTRY_AT + 55 * 60_000).map((task) => task.key)).toEqual(['io']);
  });

  it('closes a cycle that is still incomplete an hour after it began: the next pass reads every entry again', () => {
    const previous = recordedCopy(REGISTRY_AT);
    previous.complete = false;
    delete previous.dexes.io;
    expect(isRetryPass(previous, REGISTRY_AT + 3_600_000 - 1)).toBe(true);
    expect(isRetryPass(previous, REGISTRY_AT + 3_600_000)).toBe(false);
    expect(registryTasks(previous, wanted, REGISTRY_AT + 3_600_000)).toHaveLength(19);
    expect(isRetryPass(recordedCopy(REGISTRY_AT), REGISTRY_AT + 60_000)).toBe(false);
    expect(isRetryPass(null, REGISTRY_AT)).toBe(false);
  });

  it('reads every entry in a new cycle, whenever each was read in the last one (the retry reads the late ones, an hour later they are due too)', () => {
    const previous = recordedCopy(REGISTRY_AT);
    previous.dexes.flx = { ...previous.dexes.flx, readAt: REGISTRY_AT + 50 * 60_000 };
    expect(registryTasks(previous, wanted, REGISTRY_AT + 3_600_000)).toHaveLength(19);
    // Started early (not what the loop does), a complete copy gives nothing to read but what is absent.
    expect(registryTasks(previous, wanted, REGISTRY_AT + 3_600_000 - 1)).toEqual([]);
  });

  it('counts the retry from the last read of the pass, at least ten minutes and at most the cadence', () => {
    const copy = recordedCopy(REGISTRY_AT);
    copy.dexes.io = { ...copy.dexes.io, readAt: REGISTRY_AT + 18 * 60_000 };
    expect(registryRetryAfterMs(copy)).toBe(28 * 60_000);
    expect(registryRetryAfterMs(recordedCopy(REGISTRY_AT))).toBe(10 * 60_000);
    copy.dexes.io = { ...copy.dexes.io, readAt: REGISTRY_AT + 55 * 60_000 };
    expect(registryRetryAfterMs(copy)).toBe(3_600_000);
  });

  it('adds a DEX that appeared since the last pass', () => {
    const previous = recordedCopy(REGISTRY_AT);
    const grown = { dexes: [...wanted.dexes, 'newdex'], deployers: [...wanted.deployers, '0xnew'] };
    expect(registryTasks(previous, grown, REGISTRY_AT + 60_000).map((task) => `${task.kind}:${task.key}`)).toEqual(['dex:newdex', 'deployer:0xnew']);
  });
});

describe('mergeRegistryPass', () => {
  const wanted = registryWantedOf(capsCopyWithRoles()) ?? { dexes: [], deployers: [] };

  it('is a complete copy of 10 DEX and 9 deployers after a pass that read everything, and it parses', () => {
    const copy = recordedCopy();
    expect(registryCopySchema.parse(JSON.parse(JSON.stringify(copy)))).toStrictEqual(copy);
    expect(Object.keys(copy.dexes)).toHaveLength(10);
    expect(Object.keys(copy.deployers)).toHaveLength(9);
  });

  it('keeps the older value and the own older date of an entry whose call failed, while the others advance', () => {
    const previous = recordedCopy(REGISTRY_AT);
    const later = REGISTRY_AT + 3_600_000;
    const pass = {
      at: later,
      dexes: { xyz: { readAt: later + 5, netDepositUsd: 2 }, flx: { readAt: later + 25, netDepositUsd: 3 } },
      deployers: {},
      unread: 1,
    };
    const merged = mergeRegistryPass(previous, wanted, pass);
    expect(merged.dexes.xyz).toEqual({ readAt: later + 5, netDepositUsd: 2 });
    expect(merged.dexes.flx.netDepositUsd).toBe(3);
    // vntl's call failed: its figure and its date are the old ones, never dated as new.
    expect(merged.dexes.vntl).toEqual(previous.dexes.vntl);
    expect(merged.dexes.vntl.readAt).toBe(REGISTRY_AT);
    expect(merged.complete).toBe(false);
    expect(merged.readAt).toBe(later);
  });

  it('never drops a DEX whose call failed on a first pass: it is simply absent (not read), and the pass is incomplete', () => {
    const merged = mergeRegistryPass(null, wanted, { at: REGISTRY_AT, dexes: { xyz: { readAt: REGISTRY_AT, netDepositUsd: 1 } }, deployers: {}, unread: 18 });
    expect(Object.keys(merged.dexes)).toEqual(['xyz']);
    expect(merged.complete).toBe(false);
  });

  it('drops a DEX that left the caps copy and a deployer no DEX names any more, and adds one that appeared', () => {
    const previous = recordedCopy(REGISTRY_AT);
    const without = { dexes: wanted.dexes.filter((dex) => dex !== 'flx'), deployers: wanted.deployers.filter((address) => address !== deployerOf('flx')) };
    const shrunk = mergeRegistryPass(previous, without, { at: REGISTRY_AT + 1, dexes: {}, deployers: {}, unread: 0 });
    expect('flx' in shrunk.dexes).toBe(false);
    expect(deployerOf('flx') in shrunk.deployers).toBe(false);
    expect(Object.keys(shrunk.dexes)).toHaveLength(9);

    const grown = mergeRegistryPass(shrunk, wanted, {
      at: REGISTRY_AT + 2,
      dexes: { flx: { readAt: REGISTRY_AT + 2, netDepositUsd: 9 } },
      deployers: { [deployerOf('flx')]: { readAt: REGISTRY_AT + 2, delegatedHype: 1, undelegatedHype: 0, pendingWithdrawalHype: 0, nPendingWithdrawals: 0 } },
      unread: 0,
    });
    expect(Object.keys(grown.dexes)).toHaveLength(10);
    expect(grown.dexes.flx.netDepositUsd).toBe(9);
    expect(grown.complete).toBe(true);
  });
});
