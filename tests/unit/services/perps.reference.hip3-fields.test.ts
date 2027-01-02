/**
 * The roles and funding fields the caps copy keeps of `perpDexs`, and the size cap the limits copy keeps of
 * `perpDexLimits`, read from the real answers of 2026-12-07: what is parsed, what stays absent, and that a copy written
 * before these fields still parses. The existing Perpetuals tests are untouched and pass beside this file.
 */
import { capsCopySchema, limitsCopySchema, type CapsCopy, type LimitsCopy } from '../../../src/contracts/perps/reference';
import { mergeLimitsPass, parseDexLimits, parseDexLimitsWithSizeCap, parsePerpDexs, parseSizeCap } from '../../../src/services/perps/perps.reference';
import { RECORDED_LIMITS } from '../../fixtures/perps/dex-limits';
import { RECORDED_PERP_DEXS, RECORDED_DEX_CODES, capsCopyWithRoles } from '../../fixtures/hip3/registry-inputs';

const dexes = parsePerpDexs(RECORDED_PERP_DEXS);

describe('parsePerpDexs, roles', () => {
  it('reads the ten DEX of the recording, with the deployer of each', () => {
    expect(Object.keys(dexes)).toEqual(RECORDED_DEX_CODES);
    expect(RECORDED_DEX_CODES).toHaveLength(10);
    expect(dexes.xyz.deployer).toBe('0x88806a71d74ad0a510b350545c9ae490912f0888');
    expect(dexes.abcd.deployer).toBe('0x372c7f69d0ecc14f73f89bd8a7dfb41bdf29857c');
  });

  it('finds 9 distinct deployers for the 10 DEX: Markets by Kinetiq deploys two of them (km and mkts)', () => {
    const deployers = new Set(Object.values(dexes).map((entry) => entry.deployer));
    expect(deployers.size).toBe(9);
    expect(dexes.km.deployer).toBe(dexes.mkts.deployer);
  });

  it('keeps a role the answer gives as null as null (nobody holds it) and the others whole', () => {
    expect(dexes.xyz.oracleUpdater).toBeNull();
    expect(dexes.xyz.feeRecipient).toBe('0x83ffcfb1f2ad843c474b2e28df86c721cb869d3a');
    expect(dexes.hyna.feeRecipient).toBeNull();
    expect(dexes.hyna.oracleUpdater).toBe('0xaab93501e78f5105e265a1eafda10ce6530de17e');
    expect(dexes.abcd.feeRecipient).toBeNull();
    expect(dexes.abcd.oracleUpdater).toBeNull();
    // The same address is the deployer and the oracle updater on one DEX (para): both are kept, not merged.
    expect(dexes.para.oracleUpdater).toBe(dexes.para.deployer);
  });

  it('reads the sub-deployers as one entry per permission with its addresses, in the order given', () => {
    const raw = (RECORDED_PERP_DEXS as Array<{ name: string; subDeployers: Array<[string, string[]]> } | null>).find((entry) => entry?.name === 'xyz');
    expect(dexes.xyz.subDeployers).toHaveLength(11);
    expect(dexes.xyz.subDeployers?.map((entry) => entry.permission)).toEqual(raw?.subDeployers.map(([permission]) => permission));
    expect(dexes.xyz.subDeployers?.[0]).toEqual({
      permission: 'registerAsset',
      addresses: ['0x7d16f116d252db609c56d27d6c9605eb03e16657', '0x8c4190018486a2dbac2629d688136e8990170ff2', '0xc0892b4f864807ec26dde6ad8dad6914e079059d'],
    });
    expect(dexes.hyna.subDeployers).toEqual([{ permission: 'setOracle', addresses: ['0xaab93501e78f5105e265a1eafda10ce6530de17e', '0xaffde4868990b0b547dea3aaf8082b69825bbc2f'] }]);
    // A DEX with nobody named has an empty list, not an absent one: the answer carried the list.
    expect(dexes.abcd.subDeployers).toEqual([]);
  });
});

describe('parsePerpDexs, funding fields', () => {
  it('reads the funding multiplier of each market as a number', () => {
    expect(Object.keys(dexes.xyz.fundingMultipliers ?? {})).toHaveLength(147);
    expect(dexes.xyz.fundingMultipliers?.['xyz:AAPL']).toBe(0.5);
    expect(dexes.hyna.fundingMultipliers).toEqual({ 'hyna:IP': 0.01, 'hyna:LIGHTER': 1, 'hyna:LIT': 0.05 });
    expect(dexes.cash.fundingMultipliers?.['cash:BTC']).toBe(0.000001);
    expect(dexes.flx.fundingMultipliers?.['flx:GOLD']).toBe(0);
  });

  it('reads the interest rates with their sign (mkts:BVIV is negative) and the clamps', () => {
    expect(dexes.mkts.fundingInterestRates?.['mkts:BVIV']).toBe(-0.00727756);
    expect(dexes.mkts.fundingInterestRates?.['mkts:US500']).toBe(0.0000456621);
    expect(dexes.xyz.fundingInterestRates).toEqual({ 'xyz:EUR': 0, 'xyz:GBP': 0, 'xyz:JPY': 0, 'xyz:KRW': 0 });
    expect(dexes.para.fundingClamps).toEqual({ 'para:10Y': 0.005, 'para:2Y': 0.005, 'para:30Y': 0.005 });
    expect(dexes.mkts.fundingClamps).toEqual({ 'mkts:BVIV': 0.0003 });
  });

  it('keeps an empty list the answer carried as an empty map, so "none" is told from "not read"', () => {
    expect(dexes.xyz.fundingClamps).toEqual({});
    expect(dexes.km.fundingMultipliers).toEqual({});
  });

  it('still reads the caps as before: 147 markets on xyz, none on abcd', () => {
    expect(Object.keys(dexes.xyz.caps)).toHaveLength(147);
    expect(dexes.xyz.caps['xyz:AAPL']).toBe(200_000_000);
    expect(dexes.abcd.caps).toEqual({});
  });
});

describe('parsePerpDexs, an answer without the new fields', () => {
  it('gives the old-shape entry: the fields are absent, not null and not empty', () => {
    const parsed = parsePerpDexs([null, { name: 'xyz', fullName: 'XYZ', assetToStreamingOiCap: [['xyz:AAPL', '200000000.0']] }]);
    expect(parsed.xyz).toStrictEqual({ fullName: 'XYZ', caps: { 'xyz:AAPL': 200_000_000 } });
    expect('deployer' in parsed.xyz).toBe(false);
    expect('fundingMultipliers' in parsed.xyz).toBe(false);
  });

  it('leaves out a role that is not a name, a pair that is not a market and a value, and a sub-deployer that is not a permission and a list', () => {
    const parsed = parsePerpDexs([
      null,
      {
        name: 'odd',
        deployer: 7,
        oracleUpdater: '',
        feeRecipient: null,
        subDeployers: [['setOracle', ['0xaa', '', 3]], 'x', [5, []], ['halt']],
        assetToFundingMultiplier: [['odd:A', '0.5'], ['odd:B', 'abc'], ['odd:C', '-1'], [3, '1'], 'x'],
        assetToFundingInterestRate: [['odd:A', '-0.002'], ['odd:B', '']],
        assetToFundingClamp: 'not a list',
      },
    ]);
    expect(parsed.odd).toStrictEqual({
      fullName: 'odd',
      caps: {},
      feeRecipient: null,
      subDeployers: [{ permission: 'setOracle', addresses: ['0xaa'] }],
      fundingMultipliers: { 'odd:A': 0.5 },
      fundingInterestRates: { 'odd:A': -0.002 },
    });
  });
});

describe('the caps copy schema', () => {
  const merged: CapsCopy = capsCopyWithRoles(1_000);

  it('accepts the copy with roles and funding fields, and keeps every field through a round trip', () => {
    const back = capsCopySchema.parse(JSON.parse(JSON.stringify(merged)));
    expect(back).toStrictEqual(merged);
    expect(back.dexes.xyz.subDeployers).toHaveLength(11);
  });

  it('still parses a copy written before the fields existed (Redis keeps one for an hour)', () => {
    const old = { capsReadAt: 1_000, dexes: { xyz: { fullName: 'XYZ', caps: { 'xyz:AAPL': 2 } }, abcd: { fullName: 'ABCDEx', caps: {} } }, atCap: { native: { readAt: 1_000, markets: ['BTC'] } }, sources: ['hypedexer'] };
    const parsed = capsCopySchema.parse(old);
    expect(parsed.dexes.xyz).toStrictEqual({ fullName: 'XYZ', caps: { 'xyz:AAPL': 2 } });
  });
});

describe('the size cap of the limits copy', () => {
  it('reads oiSzCapPerPerp of every recorded answer as the number Hyperliquid wrote: 20 billion on xyz, 10 billion elsewhere', () => {
    expect(parseSizeCap(RECORDED_LIMITS.xyz)).toBe(20_000_000_000);
    for (const dex of RECORDED_DEX_CODES.filter((code) => code !== 'xyz')) expect([dex, parseSizeCap(RECORDED_LIMITS[dex])]).toEqual([dex, 10_000_000_000]);
  });

  it('is not part of parseDexLimits, which keeps answering dollars only', () => {
    expect(Object.keys(parseDexLimits(RECORDED_LIMITS.xyz)).sort()).toEqual(['capSumUsd', 'marketsWithCap', 'maxTransferUsd', 'totalOiCapUsd']);
  });

  it('is added by parseDexLimitsWithSizeCap, with every other figure unchanged', () => {
    for (const dex of RECORDED_DEX_CODES) {
      const withCap = parseDexLimitsWithSizeCap(RECORDED_LIMITS[dex]);
      expect([dex, { ...withCap, szCapPerPerp: undefined }]).toEqual([dex, { ...parseDexLimits(RECORDED_LIMITS[dex]), szCapPerPerp: undefined }]);
      expect(withCap.szCapPerPerp).toBe(parseSizeCap(RECORDED_LIMITS[dex]));
    }
  });

  it('leaves the field absent when the answer has none or a value that is not a size, and does not fail the ceilings', () => {
    for (const bad of [undefined, null, 'x', '-5', 'abc', '']) {
      const parsed = parseDexLimitsWithSizeCap({ totalOiCap: '10', coinToOiCap: [], oiSzCapPerPerp: bad });
      expect(parsed).toStrictEqual({ totalOiCapUsd: 10, maxTransferUsd: null, capSumUsd: 0, marketsWithCap: 0 });
    }
    expect(parseSizeCap(null)).toBeNull();
    expect(parseSizeCap([])).toBeNull();
  });

  it('flows through a pass into the copy, and an old copy (without it) still parses and is kept for a DEX whose read failed', () => {
    const read = { xyz: parseDexLimitsWithSizeCap(RECORDED_LIMITS.xyz), io: parseDexLimitsWithSizeCap(RECORDED_LIMITS.io) };
    const copy: LimitsCopy = mergeLimitsPass(null, { at: 50, wanted: ['xyz', 'io'], read, sources: ['hypedexer'] });
    expect(limitsCopySchema.parse(JSON.parse(JSON.stringify(copy))).dexes.xyz.szCapPerPerp).toBe(20_000_000_000);

    const oldCopy = { limitsReadAt: 10, missing: [], dexes: { xyz: { readAt: 10, totalOiCapUsd: 5, maxTransferUsd: null, capSumUsd: 3, marketsWithCap: 1 } }, sources: ['hypedexer'] };
    const parsed = limitsCopySchema.parse(oldCopy);
    expect(parsed.dexes.xyz.szCapPerPerp).toBeUndefined();
    const next = mergeLimitsPass(parsed, { at: 99, wanted: ['xyz'], read: {}, sources: ['hypedexer'] });
    expect(next.dexes.xyz).toStrictEqual(parsed.dexes.xyz);
  });
});
