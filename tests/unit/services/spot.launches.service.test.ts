/** When the answer of the Spot Launches tab is built again: fake copies, no I/O. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SpotLaunchesService, type SpotLaunchesDeps } from '../../../src/services/spot/launches/spot.launches.service';
import { DAY, model, NOW } from '../../fixtures/spot/market';

describe('SpotLaunchesService', () => {
  const stored: Record<string, string> = {
    'hypurrscan:auctions': JSON.stringify([{ time: NOW - DAY, deployer: '0xab', name: 'NEWT', deployGas: '-500.0' }]),
    'hypurrscan:auctions:read_at': String(NOW - 10_000),
  };
  const made = model();
  let now = NOW;
  const deps: SpotLaunchesDeps = {
    model: async () => made,
    registry: async () => null,
    store: async (key) => stored[key] ?? null,
    actions: async () => null,
    switches: { section: () => true },
    now: () => now,
  };

  it('serializes the answer once until a copy changes', async () => {
    const service = new SpotLaunchesService(deps);
    const first = await service.get();
    expect(JSON.parse(first!.json).data.paid.readAt).toBe(NOW - 10_000);
    now = NOW + 6_000;
    expect(await service.get()).toBe(first);
    stored['hypurrscan:auctions:read_at'] = String(NOW + 1_000);
    now = NOW + 12_000;
    expect(await service.get()).not.toBe(first);
  });

  it('reads nothing while the section is switched off', async () => {
    const store = jest.fn();
    const off = new SpotLaunchesService({ ...deps, switches: { section: () => false }, store });
    expect(await off.get()).toBeNull();
    expect(store).not.toHaveBeenCalled();
  });
});
