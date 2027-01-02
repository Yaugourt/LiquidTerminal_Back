/**
 * Fakes around the HIP-4 fills feed: the shared socket client, the Redis store, the provider's list and the digest of
 * the recorded 2026-12-07 08:56 reading. Nothing connects anywhere.
 */
import type { Hip4DigestRead } from '../../../src/services/hip4/hip4.digest.service';
import { Hip4FillsFeedService, type Hip4FillsClient } from '../../../src/services/hip4/hip4.fills-feed.service';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import { RECORDED_AT, RECORDED_SPOT_AT, recordedCopy, recordedDigest } from './recorded';

export class FakeFillsClient implements Hip4FillsClient {
  public fillCbs = new Set<(fills: NormalizedFill[]) => void>();
  public connCbs = new Set<(connected: boolean, at: number) => void>();
  public connection: { connected: boolean; at: number | null } = { connected: false, at: null };
  public start = jest.fn();
  public stop = jest.fn();

  public onFill(callback: (fills: NormalizedFill[]) => void): () => void {
    this.fillCbs.add(callback);
    return () => this.fillCbs.delete(callback);
  }
  public onConnectionChange(callback: (connected: boolean, at: number) => void): () => void {
    this.connCbs.add(callback);
    return () => this.connCbs.delete(callback);
  }
  public getConnection(): { connected: boolean; at: number | null } {
    return this.connection;
  }

  public fills(fills: NormalizedFill[]): void {
    for (const callback of this.fillCbs) callback(fills);
  }
  public setConnected(connected: boolean, at: number): void {
    this.connection = { connected, at: connected ? at : null };
    for (const callback of this.connCbs) callback(connected, at);
  }
}

/** The store as a Map; `down` makes it refuse, as an unreachable Redis does. */
export class FakeStore {
  public readonly values = new Map<string, string>();
  public readonly ttls = new Map<string, number>();
  public down = false;

  public get = jest.fn(async (key: string): Promise<string | null> => {
    if (this.down) throw new Error('down');
    return this.values.get(key) ?? null;
  });
  public set = jest.fn(async (key: string, value: string, ttlS: number): Promise<void> => {
    if (this.down) throw new Error('down');
    this.values.set(key, value);
    this.ttls.set(key, ttlS);
  });
}

export function recordedRead(): Hip4DigestRead {
  return { copy: recordedCopy(), digest: recordedDigest(), contextsAt: RECORDED_SPOT_AT, key: 'recorded' };
}

let tid = 1_000;

/** A live fill of the coin given, at the recorded time. */
export function liveFill(coin: string, overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  tid += 1;
  return { source: 'perp', oid: tid, tid, wallet: '0xaaa', coin, px: 0.4, sz: 10, notionalUsd: 4, side: 'B', time: RECORDED_AT, hash: '0xh', dir: 'Buy', fee: 0.02, feeToken: 'USDC', crossed: true, ...overrides };
}

export interface FeedHarness {
  feed: Hip4FillsFeedService;
  client: FakeFillsClient;
  store: FakeStore;
  fetchFills: jest.Mock<Promise<unknown>, [{ coin?: string; limit: number }]>;
  digest: jest.Mock<Promise<Hip4DigestRead>, []>;
  clock: { now: number };
  /** Moves the clock, runs what is due and waits for it. */
  run(ms?: number): Promise<void>;
}

/** Lets the promises the feed started run to their end. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

export function feedHarness(o: { store?: FakeStore; now?: number } = {}): FeedHarness {
  const client = new FakeFillsClient();
  const store = o.store ?? new FakeStore();
  const clock = { now: o.now ?? RECORDED_AT };
  const fetchFills = jest.fn<Promise<unknown>, [{ coin?: string; limit: number }]>(async () => []);
  const read = recordedRead();
  const digest = jest.fn<Promise<Hip4DigestRead>, []>(async () => read);
  const feed = new Hip4FillsFeedService({ client, store, fetchFills, digest, now: () => clock.now });
  const run = async (ms = 0): Promise<void> => {
    clock.now += ms;
    feed.tick();
    await settle();
  };
  return { feed, client, store, fetchFills, digest, clock, run };
}
