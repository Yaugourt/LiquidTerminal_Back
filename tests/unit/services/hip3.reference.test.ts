/**
 * The reference pieces (registry, caps, limits) and the reader that serves them: each piece with its copy missing,
 * old, partly read, and the reader on a Redis that fails. Copies are the recorded answers of 2026-12-07 through the
 * real parsers and the real loop; nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import {
  HIP3_REFERENCE_READ_MEMO_MS,
  HIP3_REGISTRY_KEY,
  HIP3_REGISTRY_STALE_AFTER_MS,
} from '../../../src/constants/hip3';
import { PERPS_CAPS_KEY, PERPS_CAPS_STALE_AFTER_MS, PERPS_LIMITS_KEY, PERPS_LIMITS_STALE_AFTER_MS } from '../../../src/constants/perps.cache';
import { hip3ReferenceSchema, type RegistryCopy } from '../../../src/contracts/hip3/registry';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import type { CapsCopy, LimitsCopy } from '../../../src/contracts/perps/reference';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildHip3Reference, capsBlock, limitsBlock, registryBlock } from '../../../src/services/hip3/hip3.reference';
import { Hip3ReferenceReader, Hip3CapsReader, Hip3LimitsReader, Hip3RegistryReader } from '../../../src/services/hip3/hip3.reference.reader';
import { mergeRegistryPass, parseDelegatorSummary, parsePerpDexStatus, registryWantedOf } from '../../../src/services/hip3/hip3.registry.copy';
import { mergeLimitsPass, parseDexLimitsWithSizeCap } from '../../../src/services/perps/perps.reference';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { RECORDED_LIMITS } from '../../fixtures/perps/dex-limits';
import { RECORDED_DEX_CODES, RECORDED_DEX_STATUS, REGISTRY_AT, capsCopyWithRoles, deployerOf, recordedStakeOf } from '../../fixtures/hip3/registry-inputs';

const NOW = REGISTRY_AT;
const MINUTE = 60_000;
const HOUR = 3_600_000;

/** The registry copy one complete pass at `at` leaves, through the real parsers and merge. */
function registryCopy(at: number = NOW - 5 * MINUTE): RegistryCopy {
  const wanted = registryWantedOf(capsCopyWithRoles());
  if (!wanted) throw new Error('no wanted');
  const dexes = Object.fromEntries(wanted.dexes.map((dex) => [dex, { readAt: at, ...parsePerpDexStatus(RECORDED_DEX_STATUS[dex]) }]));
  const deployers = Object.fromEntries(
    RECORDED_DEX_CODES.filter((dex) => dex !== 'mkts').map((dex) => [deployerOf(dex), { readAt: at, ...parseDelegatorSummary(recordedStakeOf(dex)) }])
  );
  return mergeRegistryPass(null, wanted, { at, dexes, deployers, unread: 0 });
}

/** The limits copy a pass over the DEX that have caps leaves, with the size cap. */
function limitsCopy(at: number = NOW - 5 * MINUTE): LimitsCopy {
  const caps = capsCopyWithRoles();
  const wanted = Object.keys(caps.dexes).filter((dex) => Object.keys(caps.dexes[dex].caps).length > 0);
  const read = Object.fromEntries(wanted.map((dex) => [dex, parseDexLimitsWithSizeCap(RECORDED_LIMITS[dex])]));
  return mergeLimitsPass(null, { at, wanted, read, sources: ['hypedexer'] });
}

const caps = (): CapsCopy => capsCopyWithRoles(NOW - 5 * MINUTE);

describe('the registry piece', () => {
  it('is ok when every DEX has a net deposit and every deployer a stake, young enough, and carries each entry with its own date', () => {
    const block = registryBlock(registryCopy(), caps(), NOW);
    expect(block).toMatchObject({ status: 'ok', readAt: NOW - 5 * MINUTE, source: ['hyperliquid'], reasons: [] });
    expect(Object.keys(block.data?.dexes ?? {})).toHaveLength(10);
    expect(Object.keys(block.data?.deployers ?? {})).toHaveLength(9);
    expect(block.data?.dexes.xyz).toEqual({ readAt: NOW - 5 * MINUTE, netDepositUsd: 1008909440.419056, stale: false });
    expect(block.data?.deployers[deployerOf('km')]).toMatchObject({ delegatedHype: 500320.65656288, stale: false });
  });

  it('is unavailable with its own reason when there is no copy, and has no data', () => {
    expect(registryBlock(null, caps(), NOW)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.REGISTRY_NO_COPY], data: null });
  });

  it('is stale when the oldest entry is older than three cadences, and says which entries are old', () => {
    const copy = registryCopy();
    copy.dexes.vntl = { ...copy.dexes.vntl, readAt: NOW - HIP3_REGISTRY_STALE_AFTER_MS - 1 };
    const block = registryBlock(copy, caps(), NOW);
    expect(block.status).toBe('stale');
    expect(block.reasons).toEqual([HIP3_REASON.REGISTRY_STALE]);
    expect(block.readAt).toBe(NOW - HIP3_REGISTRY_STALE_AFTER_MS - 1);
    expect(block.data?.dexes.vntl.stale).toBe(true);
    expect(block.data?.dexes.xyz.stale).toBe(false);
  });

  it('is ok at exactly the stale limit and stale one millisecond past it', () => {
    const copy = registryCopy(NOW - HIP3_REGISTRY_STALE_AFTER_MS);
    expect(registryBlock(copy, caps(), NOW).status).toBe('ok');
    expect(registryBlock(registryCopy(NOW - HIP3_REGISTRY_STALE_AFTER_MS - 1), caps(), NOW).status).toBe('stale');
  });

  it('is partial when a DEX has no net deposit yet (its status call failed on every pass), and the DEX is not dropped from the data it has', () => {
    const copy = registryCopy();
    delete copy.dexes.flx;
    const block = registryBlock(copy, caps(), NOW);
    expect(block.status).toBe('partial');
    expect(block.reasons).toEqual([HIP3_REASON.STATUS_NOT_READ]);
    expect('flx' in (block.data?.dexes ?? {})).toBe(false);
    expect(Object.keys(block.data?.dexes ?? {})).toHaveLength(9);
  });

  it('is partial when a deployer has no stake yet', () => {
    const copy = registryCopy();
    delete copy.deployers[deployerOf('abcd')];
    const block = registryBlock(copy, caps(), NOW);
    expect(block).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.STAKE_NOT_READ] });
  });

  it('is partial and stale together as partial, with both reasons', () => {
    const copy = registryCopy(NOW - 4 * HOUR);
    delete copy.dexes.flx;
    const block = registryBlock(copy, caps(), NOW);
    expect(block.status).toBe('partial');
    expect(block.reasons).toEqual([HIP3_REASON.REGISTRY_STALE, HIP3_REASON.STATUS_NOT_READ]);
  });

  it('is partial with stake_not_read when the caps copy names no deployer (it predates the roles)', () => {
    const old: CapsCopy = { capsReadAt: NOW - MINUTE, dexes: { xyz: { fullName: 'XYZ', caps: {} } }, atCap: {}, sources: ['hypedexer'] };
    const copy = mergeRegistryPass(null, { dexes: ['xyz'], deployers: [] }, { at: NOW - MINUTE, dexes: { xyz: { readAt: NOW - MINUTE, netDepositUsd: 5 } }, deployers: {}, unread: 0 });
    expect(registryBlock(copy, old, NOW)).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.STAKE_NOT_READ] });
  });

  it('judges only its own entries when the caps copy is missing: it cannot say what is not read', () => {
    expect(registryBlock(registryCopy(), null, NOW)).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('is ok for a copy with no entry at all and no caps copy to compare to, dated by the pass', () => {
    const empty: RegistryCopy = { readAt: NOW - MINUTE, complete: true, dexes: {}, deployers: {} };
    expect(registryBlock(empty, null, NOW)).toMatchObject({ status: 'ok', readAt: NOW - MINUTE });
  });
});

describe('the caps piece', () => {
  it('gives the roles, sub-deployers and funding fields of each DEX, null role kept as null', () => {
    const block = capsBlock(caps(), NOW);
    expect(block).toMatchObject({ status: 'ok', readAt: NOW - 5 * MINUTE, source: ['hyperliquid'], reasons: [] });
    expect(Object.keys(block.data?.dexes ?? {})).toEqual(RECORDED_DEX_CODES);
    const xyz = block.data?.dexes.xyz;
    expect(xyz?.deployer).toBe('0x88806a71d74ad0a510b350545c9ae490912f0888');
    expect(xyz?.oracleUpdater).toBeNull();
    expect(xyz?.subDeployers).toHaveLength(11);
    expect(xyz?.fundingMultipliers?.['xyz:AAPL']).toBe(0.5);
    expect(xyz?.marketsWithCap).toBe(147);
    expect(block.data?.dexes.abcd).toMatchObject({ marketsWithCap: 0, subDeployers: [], fundingMultipliers: {} });
  });

  it('is unavailable with the Perpetuals reason when there is no copy', () => {
    expect(capsBlock(null, NOW)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.CAPS_NO_COPY], data: null });
  });

  it('is stale past three of its passes (30 minutes), ok at the limit', () => {
    expect(capsBlock(capsCopyWithRoles(NOW - PERPS_CAPS_STALE_AFTER_MS), NOW).status).toBe('ok');
    expect(capsBlock(capsCopyWithRoles(NOW - PERPS_CAPS_STALE_AFTER_MS - 1), NOW)).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.CAPS_STALE] });
  });

  it('is partial with roles_not_read for a copy written before the roles existed, the fields null and the caps still counted', () => {
    const old: CapsCopy = { capsReadAt: NOW - MINUTE, dexes: { xyz: { fullName: 'XYZ', caps: { 'xyz:A': 1, 'xyz:B': 2 } } }, atCap: {}, sources: ['hypedexer'] };
    const block = capsBlock(old, NOW);
    expect(block).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.ROLES_NOT_READ], source: ['hypedexer'] });
    expect(block.data?.dexes.xyz).toEqual({
      fullName: 'XYZ',
      deployer: null,
      oracleUpdater: null,
      feeRecipient: null,
      subDeployers: null,
      fundingMultipliers: null,
      fundingInterestRates: null,
      fundingClamps: null,
      marketsWithCap: 2,
    });
  });
});

describe('the limits piece', () => {
  it('gives the ceilings and the size cap of each DEX with its own date', () => {
    const block = limitsBlock(limitsCopy(), true, NOW);
    expect(block).toMatchObject({ status: 'ok', readAt: NOW - 5 * MINUTE, source: ['hypedexer'], reasons: [] });
    expect(block.data?.dexes.xyz).toEqual({ readAt: NOW - 5 * MINUTE, totalOiCapUsd: 10_000_000_000, maxTransferUsd: 3_000_000_000, marketsWithCap: 147, szCapPerPerp: 20_000_000_000 });
    expect(block.data?.dexes.io.szCapPerPerp).toBe(10_000_000_000);
    expect(block.data?.missing).toEqual([]);
  });

  it('is unavailable with the section\'s own reason while the ceilings are switched off, and with the Perpetuals reason when they are on and not read yet', () => {
    expect(limitsBlock(null, false, NOW)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.LIMITS_OFF], data: null });
    expect(limitsBlock(null, true, NOW)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.OI_LIMITS_NOT_READ], data: null });
  });

  it('is stale past three hourly passes, ok at the limit', () => {
    expect(limitsBlock(limitsCopy(NOW - PERPS_LIMITS_STALE_AFTER_MS), true, NOW).status).toBe('ok');
    expect(limitsBlock(limitsCopy(NOW - PERPS_LIMITS_STALE_AFTER_MS - 1), true, NOW)).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.OI_LIMITS_STALE] });
  });

  it('serves a copy held after the switch went off as stale, with the reason, never as current', () => {
    expect(limitsBlock(limitsCopy(), false, NOW)).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.LIMITS_OFF] });
  });

  it('is partial when a DEX that has caps has no ceiling (its read failed and none was kept)', () => {
    const caps2 = capsCopyWithRoles();
    const wanted = Object.keys(caps2.dexes).filter((dex) => Object.keys(caps2.dexes[dex].caps).length > 0);
    const read = Object.fromEntries(wanted.filter((dex) => dex !== 'io').map((dex) => [dex, parseDexLimitsWithSizeCap(RECORDED_LIMITS[dex])]));
    const copy = mergeLimitsPass(null, { at: NOW - MINUTE, wanted, read, sources: ['hypedexer'] });
    const block = limitsBlock(copy, true, NOW);
    expect(block).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_LIMITS_DEX_MISSING] });
    expect(block.data?.missing).toEqual(['io']);
  });

  it('is partial with size_cap_not_read for a copy written before the size cap existed, the field null', () => {
    const old: LimitsCopy = { limitsReadAt: NOW - MINUTE, missing: [], dexes: { xyz: { readAt: NOW - MINUTE, totalOiCapUsd: 5, maxTransferUsd: null, capSumUsd: 3, marketsWithCap: 1 } }, sources: ['hypedexer'] };
    const block = limitsBlock(old, true, NOW);
    expect(block).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.SIZE_CAP_NOT_READ] });
    expect(block.data?.dexes.xyz.szCapPerPerp).toBeNull();
  });

  it('dates the piece by its oldest DEX, as the Open interest tab does', () => {
    const copy = limitsCopy(NOW - MINUTE);
    copy.dexes.xyz = { ...copy.dexes.xyz, readAt: NOW - 2 * HOUR };
    expect(limitsBlock(copy, true, NOW)).toMatchObject({ status: 'ok', readAt: NOW - 2 * HOUR });
  });
});

describe('buildHip3Reference', () => {
  it('builds the three pieces from the recorded copies, and the result is the contract', () => {
    const reference = buildHip3Reference({ registry: registryCopy(), caps: caps(), limits: limitsCopy(), limitsEnabled: true, now: NOW });
    expect(hip3ReferenceSchema.parse(JSON.parse(JSON.stringify(reference)))).toEqual(reference);
    expect([reference.registry.status, reference.caps.status, reference.limits.status]).toEqual(['ok', 'ok', 'ok']);
  });

  it('gives each piece its own state: nothing in Redis, every piece unavailable with its own reason', () => {
    const reference = buildHip3Reference({ registry: null, caps: null, limits: null, limitsEnabled: false, now: NOW });
    expect(reference.registry.reasons).toEqual([HIP3_REASON.REGISTRY_NO_COPY]);
    expect(reference.caps.reasons).toEqual([PERPS_REASON.CAPS_NO_COPY]);
    expect(reference.limits.reasons).toEqual([HIP3_REASON.LIMITS_OFF]);
    expect(hip3ReferenceSchema.safeParse(reference).success).toBe(true);
  });

  it('rejects a block whose data is not null exactly when it is unavailable', () => {
    const reference = buildHip3Reference({ registry: null, caps: null, limits: null, limitsEnabled: false, now: NOW });
    expect(hip3ReferenceSchema.safeParse({ ...reference, caps: { ...reference.caps, status: 'ok' } }).success).toBe(false);
  });
});

describe('Hip3ReferenceReader', () => {
  /** A Redis that holds `values` by key, can be made to fail, and counts its reads. */
  function redis(values: Record<string, unknown>) {
    const state = { values, fail: false, reads: [] as string[] };
    const store = async (key: string): Promise<string | null> => {
      state.reads.push(key);
      if (state.fail) throw new Error('redis down');
      const value = state.values[key];
      return value === undefined ? null : typeof value === 'string' ? value : JSON.stringify(value);
    };
    return { state, store };
  }

  function reader(r: ReturnType<typeof redis>, clock: { now: number }, limitsEnabled = true): Hip3ReferenceReader {
    const now = () => clock.now;
    return new Hip3ReferenceReader({
      caps: new Hip3CapsReader(r.store, now),
      limits: new Hip3LimitsReader(r.store, now),
      registry: new Hip3RegistryReader(r.store, now),
      limitsEnabled: () => limitsEnabled,
      now,
    });
  }

  const all = (): Record<string, unknown> => ({ [PERPS_CAPS_KEY]: caps(), [PERPS_LIMITS_KEY]: limitsCopy(), [HIP3_REGISTRY_KEY]: registryCopy() });

  beforeEach(() => jest.clearAllMocks());

  it('reads the three copies and builds the three pieces: all ok on the recorded copies', async () => {
    const r = redis(all());
    const reference = await reader(r, { now: NOW }).get();
    expect([reference.registry.status, reference.caps.status, reference.limits.status]).toEqual(['ok', 'ok', 'ok']);
    expect(r.state.reads.sort()).toEqual([HIP3_REGISTRY_KEY, PERPS_CAPS_KEY, PERPS_LIMITS_KEY].sort());
  });

  it('says each piece is missing on its own: an empty Redis, then only the registry written', async () => {
    const clock = { now: NOW };
    const r = redis({});
    const empty = await reader(r, clock).get();
    expect([empty.registry.status, empty.caps.status, empty.limits.status]).toEqual(['unavailable', 'unavailable', 'unavailable']);
    const only = redis({ [HIP3_REGISTRY_KEY]: registryCopy() });
    const partial = await reader(only, clock).get();
    expect(partial.registry.status).toBe('ok');
    expect(partial.caps.reasons).toEqual([PERPS_REASON.CAPS_NO_COPY]);
    // The registry piece alone cannot say what is not read: no caps copy to compare to.
    expect(partial.registry.reasons).toEqual([]);
  });

  it('says each piece is old on its own: the registry five hours old is stale while caps are young', async () => {
    const r = redis({ ...all(), [HIP3_REGISTRY_KEY]: registryCopy(NOW - 5 * HOUR) });
    const reference = await reader(r, { now: NOW }).get();
    expect(reference.registry).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.REGISTRY_STALE] });
    expect(reference.caps.status).toBe('ok');
    expect(reference.limits.status).toBe('ok');
  });

  it('says the ceilings are off when the switch is off and there is no copy, and not that they are unread', async () => {
    const values = all();
    delete values[PERPS_LIMITS_KEY];
    const reference = await reader(redis(values), { now: NOW }, false).get();
    expect(reference.limits).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.LIMITS_OFF] });
  });

  it('reads Redis again at most every 30 seconds per process however many routes ask', async () => {
    const r = redis(all());
    const clock = { now: NOW };
    const rd = reader(r, clock);
    await Promise.all([rd.get(), rd.get(), rd.get()]);
    await rd.get();
    expect(r.state.reads).toHaveLength(3);
    clock.now += HIP3_REFERENCE_READ_MEMO_MS;
    await rd.get();
    expect(r.state.reads).toHaveLength(6);
  });

  it('serves what it holds while Redis cannot be read, then nothing once the copies would have left it', async () => {
    const r = redis(all());
    const clock = { now: NOW };
    const rd = reader(r, clock);
    await rd.get();
    r.state.fail = true;
    clock.now += 2 * HIP3_REFERENCE_READ_MEMO_MS;
    const held = await rd.get();
    expect(held.registry.data).not.toBeNull();
    expect(held.caps.data).not.toBeNull();
    // The caps copy leaves Redis after an hour: then the piece is unavailable, the registry (six hours) is still served.
    clock.now += 70 * MINUTE;
    const later = await rd.get();
    expect(later.caps.status).toBe('unavailable');
    expect(later.registry.data).not.toBeNull();
  });

  it('ignores a copy that is not what this version writes, with a warning, and says it is missing', async () => {
    const r = redis({ ...all(), [HIP3_REGISTRY_KEY]: '{"readAt":1}', [PERPS_LIMITS_KEY]: 'not json' });
    const reference = await reader(r, { now: NOW }).get();
    expect(reference.registry.reasons).toEqual([HIP3_REASON.REGISTRY_NO_COPY]);
    expect(reference.limits.status).toBe('unavailable');
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(2);
  });

  it('makes no call to any upstream: its only dependency is the three copy readers', async () => {
    const r = redis(all());
    await reader(r, { now: NOW }).get();
    expect(r.state.reads).toHaveLength(3);
  });
});
