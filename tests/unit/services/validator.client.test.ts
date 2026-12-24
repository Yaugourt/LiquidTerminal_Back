/**
 * BK-P-04 validators: polled every 10 s through HypeDexer's /info relay first
 * (no Hyperliquid weight), Hyperliquid only as a fallback, read at most every
 * 30 s while the relay fails. VALIDATORS_SOURCE=hyperliquid is the former
 * behaviour: Hyperliquid only, gated by the weight rule (BK-L-28).
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const store = new Map<string, string>();
const publish = jest.fn(async () => undefined);
const setIfChanged = jest.fn(async (key: string, value: string) => {
  store.set(key, value);
});
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => { store.set(key, value); }),
    setIfChanged: (...args: unknown[]) => setIfChanged(...(args as [string, string])),
    publish: (...args: unknown[]) => publish(...(args as [])),
  },
}));

import fixture from '../../fixtures/hyperliquid/validatorSummaries.relay.json';
import { CircuitBreakerService } from '../../../src/core/circuit.breaker.service';
import { HypeDexerInfoClient, resetInfoPacing, resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';
import { ValidatorClient, validatorsSourceFromEnv, ValidatorsSource } from '../../../src/clients/hyperliquid/staking/validator';
import { adaptiveReadGate } from '../../../src/clients/hyperliquid/fast-poll';
import { hyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';
import { ValidatorSummary } from '../../../src/types/staking.types';

const VALIDATORS = fixture as unknown as ValidatorSummary[];
const onHyperliquid = (url: unknown): boolean => String(url).includes('hyperliquid.xyz');
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Internals = {
  tick(): Promise<void>;
  updateValidators(force?: boolean): Promise<void>;
  source: ValidatorsSource;
  lastDirectRead: number;
  shouldRead: () => boolean;
  UPDATE_INTERVAL: number;
};

describe('ValidatorClient', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  let relayAnswer: () => Promise<Response>;
  let now: number;
  const client = ValidatorClient.getInstance();
  const internals = client as unknown as Internals;

  const hlCalls = (): number => fetchMock.mock.calls.filter((c) => onHyperliquid(c[0])).length;
  const relayCalls = (): number => fetchMock.mock.calls.filter((c) => !onHyperliquid(c[0])).length;
  const bodyOf = (call: unknown[]): unknown => JSON.parse((call[1] as RequestInit).body as string);
  /** Ticks `count` times, 10 s apart (the poll period), starting from the current time. */
  const tickEvery10s = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i += 1) {
      await internals.tick();
      now += 10_000;
    }
  };

  beforeEach(() => {
    now = 1_800_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    store.clear();
    publish.mockClear();
    setIfChanged.mockClear();
    relayAnswer = async () => json(200, VALIDATORS);
    fetchMock = jest.fn(async (url: string) => (onHyperliquid(url) ? json(200, VALIDATORS) : relayAnswer()));
    global.fetch = fetchMock as unknown as typeof fetch;
    internals.source = 'relay';
    internals.lastDirectRead = 0;
    // The weight gate of the client reads the real clock: give it the test's.
    internals.shouldRead = adaptiveReadGate(30_000, () => now);
    resetInfoPacing(0);
    resetInfoProxyOutages();
    hyperliquidWeightMeter.reset();
    // A fresh relay breaker for every test.
    (CircuitBreakerService as unknown as { instances: Map<string, unknown> }).instances.delete('hypedexer-info');
    (HypeDexerInfoClient.getInstance() as unknown as { circuitBreaker: CircuitBreakerService }).circuitBreaker =
      CircuitBreakerService.getInstance('hypedexer-info');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    global.fetch = realFetch;
  });

  /** The weight rule's pressure: the running minute is above HL_FAST_POLL_MAX_WEIGHT. */
  const underWeightPressure = (): void => {
    jest.spyOn(hyperliquidWeightMeter, 'runningWeight').mockReturnValue(900);
  };

  it('ticks every 10 s', () => {
    expect(internals.UPDATE_INTERVAL).toBe(10_000);
  });

  describe('relay first', () => {
    it('reads the relay and never Hyperliquid when the relay answers', async () => {
      await internals.tick();
      expect(relayCalls()).toBe(1);
      expect(hlCalls()).toBe(0);
      expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/info$/);
      expect(bodyOf(fetchMock.mock.calls[0])).toEqual({ type: 'validatorSummaries' });
    });

    it('writes the same Redis key, payload and event as the Hyperliquid read did', async () => {
      await internals.tick();
      expect(setIfChanged).toHaveBeenCalledTimes(1);
      expect(setIfChanged).toHaveBeenCalledWith('staking:validators:raw_data', JSON.stringify(VALIDATORS));
      expect(publish).toHaveBeenCalledTimes(1);
      const [channel, message] = publish.mock.calls[0] as unknown as [string, string];
      expect(channel).toBe('staking:validators:updated');
      expect(JSON.parse(message)).toEqual({ type: 'DATA_UPDATED', timestamp: now });
      await expect(client.getValidatorSummariesRaw()).resolves.toEqual(VALIDATORS);
    });

    it('reads at every tick, however much Hyperliquid weight is spent: a relay read costs none', async () => {
      underWeightPressure();
      await tickEvery10s(6);
      expect(relayCalls()).toBe(6);
      expect(hlCalls()).toBe(0);
    });
  });

  describe('fallback to Hyperliquid', () => {
    const failures: Array<[string, () => Promise<Response>]> = [
      ['an error status', async () => json(502, null)],
      ['a refusal', async () => json(403, { error: 'forbidden' })],
      ['a network error', async () => Promise.reject(new TypeError('fetch failed'))],
      ['a timeout (aborted request)', async () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))],
      ['an answer that is not an array', async () => json(200, { validators: VALIDATORS })],
      ['an empty array', async () => json(200, [])],
      ['an array that is not validators', async () => json(200, [{ coin: 'BTC' }, 3])],
    ];

    it.each(failures)('reads Hyperliquid, once, after %s from the relay', async (_name, failure) => {
      relayAnswer = failure;
      await internals.tick();
      expect(relayCalls()).toBe(1);
      expect(hlCalls()).toBe(1);
      expect(String(fetchMock.mock.calls.find((c) => onHyperliquid(c[0]))?.[0])).toContain('api.hyperliquid.xyz');
      expect(JSON.parse(store.get('staking:validators:raw_data') ?? 'null')).toEqual(VALIDATORS);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('reads Hyperliquid at most every 30 s whatever the tick, so 40 weight a minute', async () => {
      relayAnswer = async () => json(502, null);
      const readAt: number[] = [];
      for (let i = 0; i < 36; i += 1) {
        const before = hlCalls();
        await internals.tick();
        if (hlCalls() > before) readAt.push(now);
        now += 10_000;
      }
      // 6 minutes of 10 s ticks: a read every 30 s, not at every tick.
      expect(readAt).toHaveLength(12);
      for (let i = 1; i < readAt.length; i += 1) {
        expect(readAt[i] - readAt[i - 1]).toBeGreaterThanOrEqual(30_000);
      }
      // Whatever the minute, 2 reads of weight 20 at most.
      const perMinute = new Map<number, number>();
      for (const t of readAt) perMinute.set(Math.floor(t / 60_000), (perMinute.get(Math.floor(t / 60_000)) ?? 0) + 1);
      expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(2);
    });

    it('holds the same pace on ticks that jitter a tenth around 10 s (9 to 11 s)', async () => {
      relayAnswer = async () => json(502, null);
      const readAt: number[] = [];
      for (let i = 0; i < 80; i += 1) {
        const before = hlCalls();
        await internals.tick();
        if (hlCalls() > before) readAt.push(now);
        now += i % 2 === 0 ? 9_000 : 11_000;
      }
      for (let i = 1; i < readAt.length; i += 1) {
        expect(readAt[i] - readAt[i - 1]).toBeGreaterThanOrEqual(30_000);
      }
    });

    it('does not write or announce on a tick held back by the 30 s pace', async () => {
      relayAnswer = async () => json(502, null);
      await internals.tick();
      publish.mockClear();
      setIfChanged.mockClear();
      now += 10_000;
      await internals.tick();
      expect(hlCalls()).toBe(1);
      expect(setIfChanged).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('goes back to the relay at once when it answers again', async () => {
      relayAnswer = async () => json(502, null);
      await internals.tick();
      relayAnswer = async () => json(200, VALIDATORS);
      now += 10_000;
      const hlBefore = hlCalls();
      await internals.tick();
      expect(hlCalls()).toBe(hlBefore);
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('lets the breaker stop asking a failing relay at every tick', async () => {
      relayAnswer = async () => json(502, null);
      await tickEvery10s(8);
      // 5 failures open the relay breaker for 30 s: the ticks after the fifth
      // do not even send a request to the relay (no timeout paid on each).
      expect(relayCalls()).toBe(5);
      const hlWhileOpen = hlCalls();
      expect(hlWhileOpen).toBeGreaterThanOrEqual(2);

      // Past the breaker's 30 s the relay is tried again.
      now += 30_000;
      await internals.tick();
      expect(relayCalls()).toBe(6);
    });

    it('still reads on a cold cache right after a direct read (forced read)', async () => {
      relayAnswer = async () => json(502, null);
      await internals.tick();
      store.clear();
      now += 1_000;
      await expect(client.getValidatorSummariesRaw()).resolves.toEqual(VALIDATORS);
      expect(hlCalls()).toBe(2);
    });

    it('rejects when both sources fail on a forced read', async () => {
      relayAnswer = async () => json(502, null);
      fetchMock.mockImplementation(async () => json(500, null));
      await expect(client.getValidatorSummariesRaw()).rejects.toThrow();
    });
  });

  describe('VALIDATORS_SOURCE=hyperliquid (the former behaviour)', () => {
    beforeEach(() => {
      internals.source = 'hyperliquid';
    });

    it('reads Hyperliquid at every tick while the weight has room, and never the relay', async () => {
      await tickEvery10s(6);
      expect(hlCalls()).toBe(6);
      expect(relayCalls()).toBe(0);
      expect(bodyOf(fetchMock.mock.calls[0])).toEqual({ type: 'validatorSummaries' });
    });

    it('is slowed to one read every 30 s by the weight rule', async () => {
      underWeightPressure();
      await tickEvery10s(6);
      expect(hlCalls()).toBe(2);
      expect(relayCalls()).toBe(0);
    });

    it('writes the same key, payload and event', async () => {
      await internals.tick();
      expect(setIfChanged).toHaveBeenCalledWith('staking:validators:raw_data', JSON.stringify(VALIDATORS));
      expect(publish).toHaveBeenCalledWith('staking:validators:updated', expect.stringContaining('DATA_UPDATED'));
    });

    it('does not fall back to anything when Hyperliquid fails', async () => {
      fetchMock.mockImplementation(async () => json(500, null));
      await expect(internals.updateValidators()).rejects.toThrow();
      expect(relayCalls()).toBe(0);
    });
  });

  describe('the relay answer parser', () => {
    const info = HypeDexerInfoClient.getInstance();

    it('accepts the recorded relayed answer (2026-12-08) as it is', async () => {
      relayAnswer = async () => json(200, VALIDATORS);
      await expect(info.validatorSummaries()).resolves.toEqual(VALIDATORS);
    });

    it('keeps the keys the routes read (commission, stake, stats, isJailed...)', () => {
      for (const row of VALIDATORS) {
        expect(Object.keys(row).sort()).toEqual(
          ['commission', 'description', 'isActive', 'isJailed', 'nRecentBlocks', 'name', 'signer', 'stake', 'stats', 'unjailableAfter', 'validator'].sort()
        );
      }
    });
  });

  describe('validatorsSourceFromEnv', () => {
    const saved = process.env.VALIDATORS_SOURCE;
    afterEach(() => {
      if (saved === undefined) delete process.env.VALIDATORS_SOURCE;
      else process.env.VALIDATORS_SOURCE = saved;
    });

    it.each([
      [undefined, 'relay'],
      ['', 'relay'],
      ['relay', 'relay'],
      ['hyperliquid', 'hyperliquid'],
      ['  Hyperliquid ', 'hyperliquid'],
      ['typo', 'relay'],
    ])('reads %p as %s', (value, expected) => {
      if (value === undefined) delete process.env.VALIDATORS_SOURCE;
      else process.env.VALIDATORS_SOURCE = value;
      expect(validatorsSourceFromEnv()).toBe(expected);
    });
  });
});
