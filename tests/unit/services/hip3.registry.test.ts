jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import { HIP3_DEX_MAX } from '../../../src/constants/hip3';
import { knownDexes } from '../../../src/services/hip3/hip3.registry';
import { recordedCapsCopy, recordedUniverse } from '../../fixtures/hip3/overview-inputs';

describe('the DEX registry', () => {
  it('resolves a code whatever its case, to its first spelling, and nothing else', () => {
    const known = knownDexes(['xyz', 'flx'], ['XYZ', 'Km']);
    expect(known.size).toBe(3);
    expect(known.codes).toEqual(['xyz', 'flx', 'Km']);
    expect(known.resolve('XYZ')).toBe('xyz');
    expect(known.resolve('km')).toBe('Km');
    expect(known.resolve('nope')).toBeNull();
    expect(known.resolve('')).toBeNull();
    expect(known.resolve('xyz:AAPL')).toBeNull();
    expect(known.resolve('__proto__')).toBeNull();
  });

  it('is bounded: more codes than the limit are not kept, so a key space cannot grow with the input', () => {
    const many = Array.from({ length: HIP3_DEX_MAX + 30 }, (_, i) => `d${i}`);
    const known = knownDexes(many);
    expect(known.size).toBe(HIP3_DEX_MAX);
    expect(known.resolve(`d${HIP3_DEX_MAX + 5}`)).toBeNull();
    expect(known.resolve('d0')).toBe('d0');
  });

  it('ignores empty codes', () => {
    expect(knownDexes([''], ['a']).codes).toEqual(['a']);
  });

  it('holds the ten recorded DEX, from the universe and from the caps copy alike', () => {
    const universe = recordedUniverse();
    const fromUniverse = knownDexes(universe.dexes.map((entry) => entry.dex));
    const fromCaps = knownDexes(Object.keys(recordedCapsCopy().dexes));
    expect(fromUniverse.size).toBe(10);
    expect([...fromUniverse.codes].sort()).toEqual([...fromCaps.codes].sort());
    expect(fromUniverse.resolve('XYZ')).toBe('xyz');
  });
});
