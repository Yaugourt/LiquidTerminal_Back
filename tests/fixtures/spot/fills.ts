/**
 * Fakes around the spot fills feed: the shared socket client, the Redis store and the model of the made-up market
 * (`market.ts`). Nothing connects anywhere.
 */
import { SpotFillsFeedService, type SpotFillsClient } from '../../../src/services/spot/section/spot.fills-feed.service';
import type { SpotModel } from '../../../src/services/spot/section/spot.model';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import { model, NOW } from './market';

export class FakeFillsClient implements SpotFillsClient {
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

/** The store as maps; `down` makes it refuse, as an unreachable Redis does. */
export class FakeStore {
  public readonly values = new Map<string, string>();
  public readonly hashes = new Map<string, Map<string, string>>();
  public down = false;

  private check(): void {
    if (this.down) throw new Error('down');
  }

  public get = jest.fn(async (key: string): Promise<string | null> => {
    this.check();
    return this.values.get(key) ?? null;
  });
  public set = jest.fn(async (key: string, value: string, _ttlS: number): Promise<void> => {
    this.check();
    this.values.set(key, value);
  });
  public hashGet = jest.fn(async (key: string): Promise<Record<string, string>> => {
    this.check();
    return Object.fromEntries(this.hashes.get(key) ?? []);
  });
  public hashSet = jest.fn(async (key: string, fields: Record<string, string>, _ttlS: number): Promise<void> => {
    this.check();
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    for (const [field, value] of Object.entries(fields)) hash.set(field, value);
    this.hashes.set(key, hash);
  });
}

let tid = 5_000;

/** A live spot fill of the pair given; `notionalUsd` follows the price and size unless given. A new trade id each call. */
export function spotFill(coin: string, over: Partial<NormalizedFill> = {}): NormalizedFill {
  tid += 1;
  const px = over.px ?? 20;
  const sz = over.sz ?? 1;
  return { source: 'spot', oid: tid, tid, wallet: '0xbuyer', coin, px, sz, notionalUsd: px * sz, side: 'B', time: NOW, hash: '0xh', crossed: true, ...over };
}

export interface FeedHarness {
  feed: SpotFillsFeedService;
  client: FakeFillsClient;
  store: FakeStore;
  clock: { now: number };
  modelRead: jest.Mock<Promise<SpotModel | null>, []>;
  /** Moves the clock and runs what is due. */
  run(ms?: number): Promise<void>;
  /** Starts, connects the socket and reads the pairs. */
  listen(): Promise<void>;
}

/** Lets the promises the feed started run to their end. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

export function feedHarness(o: { store?: FakeStore; now?: number } = {}): FeedHarness {
  const client = new FakeFillsClient();
  const store = o.store ?? new FakeStore();
  const clock = { now: o.now ?? NOW };
  const modelRead = jest.fn<Promise<SpotModel | null>, []>(async () => model());
  const feed = new SpotFillsFeedService({ client, store, model: modelRead, now: () => clock.now });
  const run = async (ms = 0): Promise<void> => {
    clock.now += ms;
    await feed.tick();
    await settle();
  };
  const listen = async (): Promise<void> => {
    feed.start();
    client.setConnected(true, clock.now);
    await settle();
    await run();
  };
  return { feed, client, store, clock, modelRead, run, listen };
}
