/**
 * `GET /hip4/fills` as its service builds it, from the real feed and the real digest of the recorded reading, fed by
 * faked sockets: the filters, the attribution by the registry, the states of the block and what the rows claim to cover.
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { HIP4_STREAM_DOWN_AFTER_MS } from '../../../src/constants/hip4';
import { hip4FillsSchema, type Hip4Fills } from '../../../src/contracts/hip4/fills';
import { Hip4FillsService, type Hip4FillsQuery } from '../../../src/services/hip4/hip4.fills.service';
import { feedHarness, liveFill, recordedRead, type FeedHarness } from '../../fixtures/hip4/fills-feed';
import { RECORDED_AT, RECORDED_FILLS } from '../../fixtures/hip4/recorded';

const ALL: Hip4FillsQuery = { market: null, deployer: null, min: 0, kind: 'trade', limit: 50 };
const digest = recordedRead().digest as NonNullable<ReturnType<typeof recordedRead>['digest']>;
/** A question of the reading with its first two outcomes, and an isolated outcome of another deployer. */
const question = digest.markets.find((market) => market.kind === 'question' && market.deployer === 'out') as { id: number };
const [first, second] = [...digest.outcomeInfo].filter(([, info]) => info.kind === 'question' && info.marketId === question.id).map(([id]) => id);
const [other, otherRow] = [...digest.outcomeInfo].map(([id, info]) => [id, info, digest.deployerByOutcome.get(id)] as const).filter(([, info, deployer]) => info.kind === 'outcome' && deployer !== 'out').map(([id, , deployer]) => [id, deployer] as const)[0];

async function started(): Promise<FeedHarness & { service: Hip4FillsService; answer(query?: Partial<Hip4FillsQuery>): Promise<Hip4Fills> }> {
  process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
  const harness = feedHarness();
  harness.feed.start();
  harness.client.setConnected(true, RECORDED_AT);
  await harness.run();
  const service = new Hip4FillsService({ feed: harness.feed, digest: harness.digest, now: () => harness.clock.now });
  const answer = async (query: Partial<Hip4FillsQuery> = {}): Promise<Hip4Fills> => {
    const outcome = await service.get({ ...ALL, ...query });
    if (outcome.kind !== 'ok') throw new Error(`no answer: ${outcome.kind}`);
    const body = JSON.parse(outcome.answer.json) as { success: boolean; data: unknown };
    return hip4FillsSchema.parse(body.data);
  };
  return { ...harness, service, answer };
}

const coins = (answer: Hip4Fills): string[] => (answer.fills.data?.rows ?? []).map((row) => row.coin);

afterEach(() => delete process.env.HIP4_LAST_TRADE_SEED_ENABLED);

describe('the rows', () => {
  it('gives each side of a trade its market, its deployer and its trade id, newest first', async () => {
    const { client, answer } = await started();
    client.fills([
      liveFill(`#${first * 10}`, { tid: 1, time: RECORDED_AT + 1, wallet: '0xbuyer' }),
      liveFill(`#${first * 10}`, { tid: 1, time: RECORDED_AT + 1, wallet: '0xseller', side: 'A', dir: 'Sell', crossed: false }),
      liveFill('#99999990', { tid: 2, time: RECORDED_AT + 2 }),
    ]);
    const { fills } = await answer();
    expect(fills).toMatchObject({ status: 'ok', readAt: RECORDED_AT + 2, source: ['hypedexer'], reasons: [] });
    expect(fills.data).toMatchObject({ source: 'stream', since: RECORDED_AT, gap: null });
    expect(fills.data?.rows.map((row) => [row.tid, row.user, row.dir, row.crossed])).toEqual([[2, '0xaaa', 'Buy', true], [1, '0xbuyer', 'Buy', true], [1, '0xseller', 'Sell', false]]);
    expect(fills.data?.rows[0]).toMatchObject({ market: null, deployer: null, outcomeId: 9999999 });
    expect(fills.data?.rows[1]).toMatchObject({ outcomeId: first, outcomeSide: 0, deployer: 'out', market: { kind: 'question', id: question.id, title: expect.any(String), outcomeName: expect.any(String) }, notionalUsdc: 4, feeUsdc: 0.02 });
    expect(fills.data?.rows[1]).not.toHaveProperty('origin');
    expect(fills.data?.rows[1]).not.toHaveProperty('venue');
  });

  it('attributes the outcome the provider labels `txyz` to `out`, as the registry does', async () => {
    const { client, answer } = await started();
    client.fills(RECORDED_FILLS.mismatched.map((fill, i) => liveFill(fill.coin, { tid: fill.tid, wallet: `0x${i}` })));
    const { fills } = await answer({ deployer: 'out' });
    expect(fills.data?.rows.length).toBe(Math.min(50, RECORDED_FILLS.mismatched.length));
    expect(fills.data?.rows.every((row) => row.deployer === 'out')).toBe(true);
    expect((await answer({ deployer: 'txyz' })).fills.data?.rows).toEqual([]);
  });

  it('filters by market (all its outcomes, both sides), deployer, notional, kind and limit', async () => {
    const { client, answer } = await started();
    client.fills([
      liveFill(`#${first * 10}`, { time: RECORDED_AT + 1 }),
      liveFill(`#${second * 10 + 1}`, { time: RECORDED_AT + 2, px: 0.9, sz: 100, notionalUsd: 90 }),
      liveFill(`#${other * 10}`, { time: RECORDED_AT + 3 }),
      liveFill(`#${first * 10}`, { time: RECORDED_AT + 4, dir: 'Merge Outcome', px: 0.5 }),
    ]);
    const market = { kind: 'question' as const, id: question.id };
    expect(coins(await answer({ market }))).toEqual([`#${second * 10 + 1}`, `#${first * 10}`]);
    expect(coins(await answer({ market, kind: 'all' }))).toEqual([`#${first * 10}`, `#${second * 10 + 1}`, `#${first * 10}`]);
    expect(coins(await answer({ deployer: otherRow }))).toEqual([`#${other * 10}`]);
    expect(coins(await answer({ market, deployer: otherRow }))).toEqual([]);
    expect(coins(await answer({ min: 90 }))).toEqual([`#${second * 10 + 1}`]);
    expect(coins(await answer({ limit: 1 }))).toEqual([`#${other * 10}`]);
    // A named outcome asked as a market is its question.
    expect((await answer({ market: { kind: 'outcome', id: first } })).filters.market).toEqual(market);
  });

  it('keeps the lines of a quiet question, its never-traded "Other" included, after the section`s ring let them go', async () => {
    const { client, answer } = await started();
    client.fills([liveFill(`#${first * 10}`, { time: RECORDED_AT + 1 })]);
    client.fills(Array.from({ length: 260 }, (_, i) => liveFill(`#${other * 10}`, { time: RECORDED_AT + 2 + i })));
    const { fills } = await answer({ market: { kind: 'question', id: question.id } });
    expect(fills.data?.rows.map((row) => row.coin)).toEqual([`#${first * 10}`]);
    expect(fills.data?.since).toBe(RECORDED_AT);
  });

  it('says from when the rows of a busy section are all there', async () => {
    const { client, answer } = await started();
    client.fills(Array.from({ length: 260 }, (_, i) => liveFill(`#${other * 10}`, { time: RECORDED_AT + 1 + i, dir: 'Merge Outcome', px: 0.5 })));
    const { fills } = await answer();
    expect(fills.data?.since).toBe(RECORDED_AT + 60);
  });

  it('refuses a market or a deployer the list does not know', async () => {
    const { service } = await started();
    expect(await service.get({ ...ALL, market: { kind: 'question', id: 999_999 } })).toEqual({ kind: 'unknown_market' });
    expect(await service.get({ ...ALL, deployer: 'nobody' })).toEqual({ kind: 'unknown_deployer' });
  });
});

describe('the states', () => {
  it('is unavailable with the feed off, or before the stream was ever reached', async () => {
    const harness = feedHarness();
    const service = new Hip4FillsService({ feed: harness.feed, digest: harness.digest, now: () => harness.clock.now });
    expect(await service.get(ALL)).toEqual({ kind: 'unavailable', reasons: ['HIP4_FILLS_FEED_OFF'] });
    harness.feed.start();
    expect(await service.get(ALL)).toEqual({ kind: 'unavailable', reasons: ['HIP4_STREAM_DOWN'] });
    harness.feed.stop();
  });

  it('cannot check a filter without a market list, and still lists the section', async () => {
    const { client, feed, clock } = await started();
    client.fills([liveFill('#14850')]);
    const service = new Hip4FillsService({ feed, digest: async () => ({ copy: null, digest: null, contextsAt: null, key: 'none' }), now: () => clock.now });
    expect(await service.get({ ...ALL, deployer: 'out' })).toEqual({ kind: 'unavailable', reasons: ['HIP4_MARKETS_NO_COPY'] });
    expect((await service.get(ALL)).kind).toBe('ok');
  });

  it('turns `stale` after a minute without the stream, then `partial` with the hole once it is back', async () => {
    const { client, answer, clock } = await started();
    client.fills([liveFill('#14850', { time: RECORDED_AT + 1 })]);
    client.setConnected(false, RECORDED_AT + 2);
    clock.now = RECORDED_AT + 2 + HIP4_STREAM_DOWN_AFTER_MS;
    expect((await answer()).fills).toMatchObject({ status: 'stale', reasons: ['HIP4_STREAM_DOWN', 'HIP4_FILLS_GAP'], data: { gap: { from: RECORDED_AT + 1, to: null } } });
    client.setConnected(true, clock.now);
    expect((await answer()).fills).toMatchObject({ status: 'partial', reasons: ['HIP4_FILLS_GAP'], data: { gap: { from: RECORDED_AT + 1, to: clock.now } } });
    // Rows the limit cut after the hole say nothing of it.
    client.fills([liveFill('#14850', { time: clock.now + 1 }), liveFill('#14850', { time: clock.now + 2 })]);
    expect((await answer({ limit: 2 })).fills).toMatchObject({ status: 'ok', data: { gap: null } });
  });

  it('keeps the same ETag while nothing changes and changes it with a new line', async () => {
    const { client, service, clock } = await started();
    client.fills([liveFill('#14850')]);
    const etag = async (): Promise<string> => {
      const outcome = await service.get(ALL);
      return outcome.kind === 'ok' ? outcome.answer.etag : '';
    };
    const before = await etag();
    clock.now += 5_000;
    expect(await etag()).toBe(before);
    client.fills([liveFill('#14850', { time: RECORDED_AT + 1 })]);
    expect(await etag()).not.toBe(before);
  });
});
