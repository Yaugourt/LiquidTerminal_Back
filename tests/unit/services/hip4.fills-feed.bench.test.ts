/**
 * Cost of the HIP-4 fills feed, measured and printed, never asserted on time (a timing assertion is a flaky test):
 * a fill of another market (what nearly every fill is), a HIP-4 fill, an answer of the route and the copies written to
 * Redis. What is asserted is that the RAM stays inside its caps whatever the number of fills.
 *
 * The fills are those the socket hands over (normalized), on every outcome of the recorded market list, both sides, so
 * that every coin and deployer ring fills up: the worst case of the RAM.
 *
 * Run it to see the numbers: `npx jest -w 1 tests/unit/services/hip4.fills-feed.bench -- --silent=false`.
 */
import { runInNewContext } from 'vm';
import { setFlagsFromString } from 'v8';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { HIP4_FILLS_RING_COIN, HIP4_FILLS_RING_DEPLOYER, HIP4_FILLS_RING_GLOBAL, HIP4_FILLS_RING_KEY, HIP4_LAST_TRADES_KEY } from '../../../src/constants/hip4';
import { Hip4FillsService } from '../../../src/services/hip4/hip4.fills.service';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import { feedHarness, liveFill } from '../../fixtures/hip4/fills-feed';
import { RECORDED_AT, recordedDigest } from '../../fixtures/hip4/recorded';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const FRAMES = 100_000;
const RUNS = 5;

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Frame `i` of two fills on the given coins; its time rises by the millisecond. */
function frame(coins: string[], i: number): NormalizedFill[] {
  return [0, 1].map((k) => liveFill(coins[(i * 7 + k * 13) % coins.length], { time: RECORDED_AT + i, wallet: `0x${((i * 31 + k) % 5_000).toString(16).padStart(40, '0')}`, dir: k === 0 ? 'Buy' : 'Sell' }));
}

describe('the cost of the HIP-4 fills feed', () => {
  it('is measured per fill, per answer and per copy, and stays inside its caps', async () => {
    process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
    const harness = feedHarness();
    const { feed, client, store, run } = harness;
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    await run(5_000);

    const outcomes = [...recordedDigest().outcomeInfo.keys()];
    const hip4 = outcomes.flatMap((id) => [`#${id * 10}`, `#${id * 10 + 1}`]);
    const others = ['BTC', 'ETH', 'HYPE', 'xyz:GOLD', '@107', 'PURR/USDC'];

    let sent = 0;
    /** Median over the runs, each with new frames made before the clock starts: a replay would not be a stream. */
    const nsPerFill = (coins: string[]): number => {
      const runs: number[] = [];
      for (let r = 0; r < RUNS; r++) {
        const batches = Array.from({ length: FRAMES }, () => frame(coins, sent++));
        gc();
        const started = process.hrtime.bigint();
        for (const batch of batches) client.fills(batch);
        runs.push(Number(process.hrtime.bigint() - started) / (FRAMES * 2));
      }
      return median(runs);
    };

    // What the state keeps of 200,000 fills handed over and then dropped by their sender.
    gc();
    const heapBefore = process.memoryUsage().heapUsed;
    for (let i = 0; i < FRAMES; i++) client.fills(frame(hip4, sent++));
    gc();
    const held = (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;

    nsPerFill(others); // warm up
    const other = nsPerFill(others);
    const own = nsPerFill(hip4);

    const service = new Hip4FillsService({ feed, digest: harness.digest, now: () => harness.clock.now });
    const answerMs = async (query: Parameters<Hip4FillsService['get']>[0]): Promise<[number, number]> => {
      let bytes = 0;
      const started = process.hrtime.bigint();
      for (let i = 0; i < 200; i++) {
        const outcome = await service.get(query);
        bytes = outcome.kind === 'ok' ? outcome.answer.json.length : 0;
      }
      return [Number(process.hrtime.bigint() - started) / 200 / 1e6, bytes];
    };
    const base = { market: null, deployer: null, min: 0, kind: 'trade' as const, limit: 50 };
    const [plainMs, plainBytes] = await answerMs(base);
    const [deployerMs] = await answerMs({ ...base, deployer: 'out' });
    const question = recordedDigest().markets.find((market) => market.kind === 'question') as { id: number };
    const [marketMs] = await answerMs({ ...base, market: { kind: 'question', id: question.id } });

    const saveStarted = process.hrtime.bigint();
    await run(30_000);
    const saveMs = Number(process.hrtime.bigint() - saveStarted) / 1e6;
    const size = (key: string): number => (store.values.get(key) ?? '').length;

    console.log(`[bench] a fill of another market: ${other.toFixed(1)} ns; a HIP-4 fill: ${own.toFixed(0)} ns (median of ${RUNS} runs of ${FRAMES * 2} fills); heap held by the HIP-4 state ${held.toFixed(2)} MB`);
    console.log(`[bench] answer of 50 rows: ${plainMs.toFixed(3)} ms (${plainBytes} bytes), by deployer ${deployerMs.toFixed(3)} ms, by market ${marketMs.toFixed(3)} ms`);
    console.log(`[bench] one save: ${saveMs.toFixed(1)} ms; list copy ${size(HIP4_FILLS_RING_KEY)} bytes, last trades ${size(HIP4_LAST_TRADES_KEY)} bytes, one day of counters ${size('hip4:fees:day:2026-12-07')} bytes`);

    const list = feed.list.linesOf(null, null);
    expect(list.lines).toHaveLength(HIP4_FILLS_RING_GLOBAL);
    for (const deployer of ['out', 'skew', 'fox']) expect(feed.list.linesOf(null, deployer).lines.length).toBeLessThanOrEqual(HIP4_FILLS_RING_GLOBAL + HIP4_FILLS_RING_DEPLOYER);
    expect(feed.list.linesOf(outcomes, null).lines.length).toBeLessThanOrEqual(HIP4_FILLS_RING_GLOBAL + hip4.length * HIP4_FILLS_RING_COIN);
    feed.stop();
    delete process.env.HIP4_LAST_TRADE_SEED_ENABLED;
  }, 120_000);
});
