/**
 * The one relay-first read the background loops share: the data indexer's relay first, Hyperliquid for that same read
 * when it fails, the weight gate asked only before a Hyperliquid call, and the setting that turns the relay off.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { ReferenceDeferred, relayFirstRead } from '../../../src/services/perps/perps.reference.service';
import { infoSourceEnv } from '../../../src/utils/env';
import { resetRelayState } from '../../fixtures/relay-first/fake-relay';

beforeEach(() => resetRelayState());

describe('relayFirstRead', () => {
  it('answers from the relay and touches neither Hyperliquid nor the gate', async () => {
    const hasRoom = jest.fn(() => true);
    const hyperliquid = jest.fn(async () => 'hl');
    const read = relayFirstRead(hasRoom);
    await expect(read('x', async () => 'relay', hyperliquid)).resolves.toEqual({ answer: 'relay', source: 'hypedexer' });
    expect(hyperliquid).not.toHaveBeenCalled();
    expect(hasRoom).not.toHaveBeenCalled();
  });

  it('reads Hyperliquid for the same read when the relay fails, after asking the gate once', async () => {
    const hasRoom = jest.fn(() => true);
    const read = relayFirstRead(hasRoom);
    await expect(
      read('x', async () => { throw new Error('HTTP 500'); }, async () => 'hl')
    ).resolves.toEqual({ answer: 'hl', source: 'hyperliquid' });
    expect(hasRoom).toHaveBeenCalledTimes(1);
  });

  it('defers a Hyperliquid read over a closed gate and never forces it', async () => {
    const hyperliquid = jest.fn(async () => 'hl');
    const read = relayFirstRead(() => false);
    await expect(read('x', async () => { throw new Error('down'); }, hyperliquid)).rejects.toBeInstanceOf(ReferenceDeferred);
    expect(hyperliquid).not.toHaveBeenCalled();
  });

  it('reads Hyperliquid alone behind the same gate when no relay read is given (the setting on hyperliquid)', async () => {
    const hasRoom = jest.fn(() => true);
    const read = relayFirstRead(hasRoom);
    await expect(read('x', null, async () => 'hl')).resolves.toEqual({ answer: 'hl', source: 'hyperliquid' });
    expect(hasRoom).toHaveBeenCalledTimes(1);
    await expect(relayFirstRead(() => false)('x', null, async () => 'hl')).rejects.toBeInstanceOf(ReferenceDeferred);
  });
});

describe('infoSourceEnv', () => {
  const NAME = 'TEST_RELAY_FIRST_SOURCE';
  afterEach(() => delete process.env[NAME]);

  it('is relay unless the setting says hyperliquid (any case, spaces ignored)', () => {
    expect(infoSourceEnv(NAME)).toBe('relay');
    for (const value of ['relay', '', 'RELAY', 'anything else']) {
      process.env[NAME] = value;
      expect(infoSourceEnv(NAME)).toBe('relay');
    }
    for (const value of ['hyperliquid', ' HyperLiquid ']) {
      process.env[NAME] = value;
      expect(infoSourceEnv(NAME)).toBe('hyperliquid');
    }
  });
});
