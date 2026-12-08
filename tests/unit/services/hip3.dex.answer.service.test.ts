/** The answer services of the DEXs tab and the DEX page with fake inputs: what is read, in which order, and what is kept. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import { Hip3DexAnswerService, type Hip3DexAnswerDeps } from '../../../src/services/hip3/hip3.dex.answer.service';
import { Hip3DexsService, type Hip3DexsDeps } from '../../../src/services/hip3/hip3.dexs.service';
import type { Hip3DigestRead } from '../../../src/services/hip3/hip3.digest.service';
import { knownDexes } from '../../../src/services/hip3/hip3.registry';
import { dexsInput } from '../../fixtures/hip3/dexs-inputs';
import { RECORDED_AT } from '../../fixtures/hip3/overview-inputs';

async function deps(): Promise<Hip3DexAnswerDeps & Hip3DexsDeps & { calls: Record<string, jest.Mock> }> {
  const input = await dexsInput();
  const read: Hip3DigestRead = { snapshot: input.snapshot!, built: input.built, metas: input.metas, metasReadAt: input.metasReadAt, tokenNamesReadAt: input.tokenNamesReadAt, key: 'k1' };
  const calls = { registry: jest.fn(async () => knownDexes(['xyz', 'hyna', 'io'])), digest: jest.fn(async () => read), reference: jest.fn(async () => input.reference), registrations: jest.fn(async () => input.registrations), events: jest.fn(async () => null) };
  return { ...calls, eventsEnabled: () => true, enabled: () => true, now: () => RECORDED_AT, calls };
}

describe('the DEX page service', () => {
  it('resolves the code first: an unknown one reads nothing else', async () => {
    const d = await deps();
    const service = new Hip3DexAnswerService(d);
    expect(await service.get('nope')).toEqual({ kind: 'unknown_dex' });
    expect(d.calls.registry).toHaveBeenCalledTimes(1);
    for (const name of ['digest', 'reference', 'registrations']) expect(d.calls[name]).not.toHaveBeenCalled();
  });

  it('resolves the code whatever its case, to the code of the registry, and keeps the answer 10 s for the same inputs', async () => {
    const d = await deps();
    const service = new Hip3DexAnswerService(d);
    const first = await service.get('Io');
    const second = await service.get('IO');
    expect(first.kind).toBe('ok');
    if (first.kind === 'ok' && second.kind === 'ok') expect(second.answer).toBe(first.answer);
    expect(JSON.parse((first as { answer: { json: string } }).answer.json).data.identity.data.dex).toBe('io');
    // Ten seconds later the statuses that follow the clock are worked out again.
    const later = new Hip3DexAnswerService({ ...d, now: () => RECORDED_AT + 11_000 });
    expect(await later.get('io')).toMatchObject({ kind: 'ok' });
  });

  it('says "not yet" without a registry (no market snapshot) or without a digest, and nothing when switched off', async () => {
    const d = await deps();
    expect(await new Hip3DexAnswerService({ ...d, registry: async () => null }).get('xyz')).toEqual({ kind: 'unavailable' });
    expect(await new Hip3DexAnswerService({ ...d, digest: async () => null }).get('xyz')).toEqual({ kind: 'unavailable' });
    expect(await new Hip3DexAnswerService({ ...d, enabled: () => false }).get('xyz')).toEqual({ kind: 'unavailable' });
  });

  it('rebuilds when an entry of the registry copy was renewed though the oldest one was not', async () => {
    const d = await deps();
    const service = new Hip3DexAnswerService(d);
    const first = await service.get('xyz');
    const reference = await d.reference();
    reference.registry.data!.dexes.xyz = { ...reference.registry.data!.dexes.xyz, readAt: reference.registry.data!.dexes.xyz.readAt + 1_000, netDepositUsd: 7 };
    const second = await service.get('xyz');
    expect(second).not.toEqual(first);
  });
});

describe('the DEXs tab service', () => {
  it('serves one answer per version of its inputs', async () => {
    const d = await deps();
    const service = new Hip3DexsService(d);
    const first = await service.get();
    expect(await service.get()).toBe(first);
    expect(first?.etag).toMatch(/^W\/"hip3-dexs-[0-9a-f]{16}"$/);
    const body = JSON.parse(first!.json) as { success: boolean; data: { updatedAt: number; seq: number } };
    expect(body.success).toBe(true);
    expect(body.data.updatedAt).toBe(RECORDED_AT);
  });

  it('keeps the ETag when only the snapshot id moved, and changes it when a figure does', async () => {
    const d = await deps();
    const first = await new Hip3DexsService(d).get();
    const read = await d.digest();
    const rebuilt = await new Hip3DexsService({ ...d, digest: async () => ({ ...read!, key: 'k2', snapshot: { ...read!.snapshot, seq: read!.snapshot.seq + 1 } }) }).get();
    expect(rebuilt?.etag).toBe(first?.etag);
    expect(rebuilt?.json).not.toBe(first?.json);
    const reference = await d.reference();
    reference.registry.data!.dexes.xyz = { ...reference.registry.data!.dexes.xyz, netDepositUsd: 1 };
    expect((await new Hip3DexsService({ ...d, digest: async () => ({ ...read!, key: 'k3' }) }).get())?.etag).not.toBe(first?.etag);
  });

  it('is null (a 503) when switched off or when there is no digest', async () => {
    const d = await deps();
    expect(await new Hip3DexsService({ ...d, enabled: () => false }).get()).toBeNull();
    expect(await new Hip3DexsService({ ...d, digest: async () => null }).get()).toBeNull();
  });
});
