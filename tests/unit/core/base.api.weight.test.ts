/** The wiring of the weight cap: every Hyperliquid /info request of a client takes its weight, and a full minute stops the next one. */
import { BaseApiService } from '../../../src/core/base.api.service';
import { hyperliquidWeightBudget } from '../../../src/utils/hyperliquid-weight-budget';
import { hyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';

class Client extends BaseApiService {}
const hyperliquid = new Client('https://api.hyperliquid.xyz/info');
const other = new Client('https://example.org/data');
const realFetch = global.fetch;
const answer = (body: unknown, status = 200) => jest.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
afterEach(() => {
  jest.useRealTimers();
  hyperliquidWeightMeter.reset();
  global.fetch = realFetch;
});

it('counts the request and its rows, a failed one too, and nothing for another host', async () => {
  global.fetch = answer(Array(400).fill({}));
  await other.post('', { type: 'userFills' });
  expect(hyperliquidWeightBudget.spent()).toBe(0);
  await hyperliquid.post('', { type: 'userFills' });
  expect(hyperliquidWeightBudget.spent()).toBe(40);
  global.fetch = answer({}, 429);
  await expect(hyperliquid.post('', { type: 'validatorSummaries' })).rejects.toThrow('429');
  expect(hyperliquidWeightBudget.spent()).toBe(60);
});

it('sends no more than the cap when a hundred reads start together, and fails the ones with no room without a retry', async () => {
  jest.setSystemTime(Date.now() + 120_000);
  const sent = answer({});
  global.fetch = sent;
  const reads = Array.from({ length: 100 }, () => hyperliquid.post('', { type: 'validatorSummaries' }).then(() => 'read', (error: { code?: string }) => error.code));
  await jest.advanceTimersByTimeAsync(20_000);
  const ended = await Promise.all(reads);
  expect(sent).toHaveBeenCalledTimes(50);
  expect(ended.filter((end) => end === 'read')).toHaveLength(50);
  expect(ended.filter((end) => end === 'HYPERLIQUID_BUDGET')).toHaveLength(50);
});

it('keeps the most the rows can add when the body of an answer does not read', async () => {
  jest.setSystemTime(Date.now() + 600_000);
  global.fetch = jest.fn(async () => new Response('{"cut', { status: 200 })) as unknown as typeof fetch;
  const read = expect(hyperliquid.post('', { type: 'userFills' })).rejects.toThrow();
  await jest.advanceTimersByTimeAsync(30_000);
  await read;
  // Three tries of 20, each with the 100 of 2,000 rows.
  expect(hyperliquidWeightBudget.spent()).toBe(360);
});

it('keeps the most the rows can add when our own time limit cuts a request that was sent', async () => {
  jest.setSystemTime(Date.now() + 1_200_000);
  global.fetch = jest.fn(
    (_url: unknown, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      })
  ) as unknown as typeof fetch;
  class OneTry extends BaseApiService {
    read = () => this.fetchWithTimeout('', { method: 'POST', body: JSON.stringify({ type: 'userFills' }) }, 5_000);
  }
  const read = expect(new OneTry('https://api.hyperliquid.xyz/info').read()).rejects.toThrow('Request timeout');
  await jest.advanceTimersByTimeAsync(5_000);
  await read;
  expect(hyperliquidWeightBudget.spent()).toBe(120);
});
