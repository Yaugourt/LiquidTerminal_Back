/**
 * What the digest is made from, as the routes read it: the outcome contexts of the spot poller's copy (parsed from the
 * recorded `spot:raw_data`), the digest service that builds once per version of its inputs, and the overview service
 * that serializes once per version and per ten seconds. Redis is a fake; nothing here reads an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { HIP4_CONTEXTS_MEMO_MS, HIP4_OVERVIEW_MEMO_MS, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
import { parseOutcomeContexts } from '../../../src/services/hip4/hip4.contexts';
import { Hip4ContextsReader } from '../../../src/services/hip4/hip4.contexts.reader';
import { Hip4DigestService } from '../../../src/services/hip4/hip4.digest.service';
import { Hip4OverviewService } from '../../../src/services/hip4/hip4.overview.service';
import { RECORDED_AT, RECORDED_SPOT_AT, RECORDED_SPOT_RAW, recordedContexts, recordedCopy } from '../../fixtures/hip4/recorded';

describe('the outcome contexts of the spot poller copy', () => {
  it('keeps only the # coins of the recorded copy, with the three fields as numbers (the poller writes strings)', () => {
    const contexts = parseOutcomeContexts(JSON.parse(RECORDED_SPOT_RAW));
    expect(contexts).not.toBeNull();
    expect(contexts?.get('#615620')).toEqual({ dayBaseVlm: 5803, circulatingSupply: 2081, midPx: 0.42564 });
    expect(contexts?.has('PURR/USDC')).toBe(false);
    expect([...(contexts?.keys() ?? [])].every((coin) => /^#\d+$/.test(coin))).toBe(true);
    // Both sides of all 328 outcomes are there.
    expect(contexts?.size).toBe(656);
  });

  it.each([
    ['null', null],
    ['an object', {}],
    ['a pair without contexts', [{}, 'x']],
    ['contexts of spot pairs only', [{}, [{ coin: 'PURR/USDC', dayBaseVlm: '1' }]]],
    ['an empty list', [{}, []]],
  ])('is null for %s, so a copy that is not one never reads as "no market traded"', (_label, raw) => {
    expect(parseOutcomeContexts(raw)).toBeNull();
  });

  it('reads a figure it cannot read as null', () => {
    const contexts = parseOutcomeContexts([{}, [{ coin: '#10', dayBaseVlm: 'abc', circulatingSupply: '' }, { coin: '#11', dayBaseVlm: 7, circulatingSupply: null }]]);
    expect(contexts?.get('#10')).toEqual({ dayBaseVlm: null, circulatingSupply: null, midPx: null });
    expect(contexts?.get('#11')).toEqual({ dayBaseVlm: 7, circulatingSupply: null, midPx: null });
  });
});

describe('the contexts reader', () => {
  function reader(o: { raw?: string | null; at?: string | null; fail?: boolean } = {}) {
    const clock = { now: RECORDED_AT };
    const state = { raw: o.raw === undefined ? RECORDED_SPOT_RAW : o.raw, at: o.at === undefined ? String(RECORDED_SPOT_AT) : o.at, fail: o.fail ?? false };
    const store = jest.fn(async (key: string) => {
      if (state.fail) throw new Error('redis down');
      return key === HIP4_SPOT_RAW_KEY ? state.raw : key === HIP4_SPOT_RAW_AT_KEY ? state.at : null;
    });
    return { reader: new Hip4ContextsReader(store, () => clock.now), clock, store, state };
  }

  it('reads the two keys once per memo window however many ask, and gives the write time of the poller', async () => {
    const r = reader();
    const reads = await Promise.all([r.reader.get(), r.reader.get()]);
    expect(reads[0]?.readAt).toBe(RECORDED_SPOT_AT);
    expect(reads[0]?.contexts.size).toBe(656);
    expect(r.store).toHaveBeenCalledTimes(2);
    r.clock.now += HIP4_CONTEXTS_MEMO_MS - 1;
    await r.reader.get();
    expect(r.store).toHaveBeenCalledTimes(2);
    r.clock.now += 1;
    await r.reader.get();
    expect(r.store).toHaveBeenCalledTimes(4);
  });

  it('is null without a copy, without a write time (it could not be told stale), or when the copy is not JSON', async () => {
    expect(await reader({ raw: null }).reader.get()).toBeNull();
    expect(await reader({ at: null }).reader.get()).toBeNull();
    expect(await reader({ at: 'not a number' }).reader.get()).toBeNull();
    expect(await reader({ raw: 'not json' }).reader.get()).toBeNull();
  });

  it('keeps the last read while Redis cannot be read', async () => {
    const r = reader();
    expect(await r.reader.get()).not.toBeNull();
    r.state.fail = true;
    r.clock.now += HIP4_CONTEXTS_MEMO_MS;
    expect((await r.reader.get())?.readAt).toBe(RECORDED_SPOT_AT);
    expect(await reader({ fail: true }).reader.get()).toBeNull();
  });
});

describe('the digest service', () => {
  const contexts = () => ({ contexts: recordedContexts(), readAt: RECORDED_SPOT_AT });

  it('builds the digest once per version of the copies, and again when one of them changes', async () => {
    let copy = recordedCopy();
    const markets = jest.fn(async () => copy);
    const service = new Hip4DigestService({ markets, contexts: async () => contexts() });
    const first = await service.get();
    const second = await service.get();
    expect(second).toBe(first);
    expect(first.digest?.totals.marketsOpen).toBe(206);
    expect(first.contextsAt).toBe(RECORDED_SPOT_AT);
    copy = recordedCopy({ at: RECORDED_AT + 60_000 });
    const third = await service.get();
    expect(third).not.toBe(first);
    expect(third.copy?.readAt).toBe(RECORDED_AT + 60_000);
  });

  it('answers a read with nothing in it, never null and never an error, when the copies are missing or their reads throw', async () => {
    const service = new Hip4DigestService({ markets: async () => { throw new Error('redis'); }, contexts: async () => { throw new Error('redis'); } });
    const read = await service.get();
    expect(read).toMatchObject({ copy: null, digest: null, contextsAt: null });
  });

  it('builds without contexts when only the contexts are missing', async () => {
    const service = new Hip4DigestService({ markets: async () => recordedCopy(), contexts: async () => null });
    const read = await service.get();
    expect(read.digest?.totals.contracts24h).toBeNull();
    expect(read.contextsAt).toBeNull();
  });
});

describe('the overview service', () => {
  function service(o: { copy?: ReturnType<typeof recordedCopy> | null; enabled?: boolean } = {}) {
    // Start on a boundary of the memo window, so that `window - 1 ms` later is still inside it.
    const clock = { now: Math.floor(RECORDED_AT / HIP4_OVERVIEW_MEMO_MS) * HIP4_OVERVIEW_MEMO_MS };
    const digestService = new Hip4DigestService({ markets: async () => (o.copy === undefined ? recordedCopy() : o.copy), contexts: async () => ({ contexts: recordedContexts(), readAt: RECORDED_SPOT_AT }) });
    const digest = jest.spyOn(digestService, 'get');
    const enabled = { on: o.enabled ?? true };
    return { clock, digest, enabled, service: new Hip4OverviewService({ digest: () => digestService.get(), enabled: () => enabled.on, now: () => clock.now }) };
  }

  it('serializes once per ten seconds and per version of its inputs', async () => {
    const s = service();
    const first = await s.service.get();
    s.clock.now += HIP4_OVERVIEW_MEMO_MS - 1;
    expect(await s.service.get()).toBe(first);
    s.clock.now += 1;
    const next = await s.service.get();
    expect(next).not.toBe(first);
    // The same figures: the same ETag, so a client holding it gets a 304.
    expect(next?.etag).toBe(first?.etag);
  });

  it('is null when the section is off, and when no block has data', async () => {
    const off = service({ enabled: false });
    expect(await off.service.get()).toBeNull();
    expect(off.digest).not.toHaveBeenCalled();
    expect(await service({ copy: null }).service.get()).toBeNull();
  });

  it('wraps the figures in the standard envelope', async () => {
    const answer = await service().service.get();
    const body = JSON.parse(answer?.json ?? 'null');
    expect(body.success).toBe(true);
    expect(Object.keys(body.data).sort()).toEqual(['activity', 'asOf', 'byCategory', 'byDeployer', 'closingSoon', 'glance', 'latestSettled', 'mostTraded', 'moves']);
  });
});
