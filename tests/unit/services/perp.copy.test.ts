/**
 * The reader of the native contexts' copy in Redis: what it takes as a copy,
 * and that it never falls back to an upstream read.
 */
const mockMget = jest.fn();
jest.mock('../../../src/core/redis.service', () => ({ redisService: { mget: (...args: unknown[]) => mockMget(...args) } }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { PERP_RAW_AT_KEY, PERP_RAW_KEY, readPerpContextsCopy } from '../../../src/clients/hyperliquid/perp/perp.copy';
import { FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

describe('readPerpContextsCopy', () => {
  beforeEach(() => mockMget.mockReset());

  it('reads the copy and its write time in one round trip', async () => {
    mockMget.mockResolvedValue([JSON.stringify(FULL_NATIVE), '1795000000000']);
    expect(await readPerpContextsCopy()).toEqual({ contexts: FULL_NATIVE, at: 1_795_000_000_000 });
    expect(mockMget).toHaveBeenCalledTimes(1);
    expect(mockMget).toHaveBeenCalledWith([PERP_RAW_KEY, PERP_RAW_AT_KEY]);
  });

  it('keeps a copy that has no write time, with a null time', async () => {
    mockMget.mockResolvedValue([JSON.stringify(FULL_NATIVE), null]);
    expect((await readPerpContextsCopy())?.at).toBeNull();
    mockMget.mockResolvedValue([JSON.stringify(FULL_NATIVE), 'not a number']);
    expect((await readPerpContextsCopy())?.at).toBeNull();
  });

  it('is null with no copy, with Redis unreadable, or with a copy that is not [meta, contexts]', async () => {
    mockMget.mockResolvedValue([null, '1']);
    expect(await readPerpContextsCopy()).toBeNull();
    mockMget.mockResolvedValue(null);
    expect(await readPerpContextsCopy()).toBeNull();
    for (const bad of ['{', '[]', '[1,2]', JSON.stringify([{ universe: 'x' }, []]), JSON.stringify([{ universe: [] }, {}]), JSON.stringify([{ universe: [] }, [], []])]) {
      mockMget.mockResolvedValue([bad, '1']);
      expect(await readPerpContextsCopy()).toBeNull();
    }
  });
});
