/**
 * The running TWAP orders the TWAP view keeps for the Order flow tab (the view is extended, not forked): perpetual and
 * spot kept with `isPerp`, HIP-4 outcomes and unusable rows left out, newest first, capped and flagged when cut.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { twapViewSchema } from '../../../src/contracts/perps/twap';
import { buildTwapView, runningOrders } from '../../../src/services/perps/perps.twap';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';

const READ_AT = Date.UTC(2026, 11, 6, 11, 16, 0);
const H = 3_600_000;
const recorded = JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps/order-flow-twaps-running-2026-12-06.json'), 'utf8')) as { running: IndexerTwap[] };

const row = (over: Partial<IndexerTwap> & Pick<IndexerTwap, 'twapId'>): IndexerTwap => ({
  status: 'activated', coin: 'BTC', user: '0xABC', side: 'B', sz: 10, executedSz: 0, executedNtl: 0, minutes: 60, reduceOnly: false, randomize: false,
  startTime: new Date(READ_AT - H).toISOString().replace('Z', ''), updatedAt: new Date(READ_AT - H).toISOString().replace('Z', ''), ...over,
});

describe('the running orders of the TWAP view', () => {
  it('keeps perpetual markets (native and HIP-3) and spot pairs, tells them apart, and drops HIP-4 outcomes', () => {
    const { orders, complete } = runningOrders([row({ twapId: 1, coin: 'BTC' }), row({ twapId: 2, coin: 'xyz:GOLD' }), row({ twapId: 3, coin: '@107' }), row({ twapId: 4, coin: 'PURR/USDC' }), row({ twapId: 5, coin: '#12' })]);
    expect(orders.map((o) => [o.twapId, o.coin, o.isPerp]).sort((a, b) => (a[0] as number) - (b[0] as number))).toEqual([
      [1, 'BTC', true], [2, 'xyz:GOLD', true], [3, '@107', false], [4, 'PURR/USDC', false],
    ]);
    expect(complete).toBe(true);
  });

  it('keeps only running orders, a wallet in lower case, the start in ms, and the side as the exchange writes it', () => {
    const { orders } = runningOrders([row({ twapId: 1, status: 'finished' }), row({ twapId: 2, status: 'waitingForTrigger' }), row({ twapId: 3, user: '0xAbC', startTime: '2026-12-06T10:16:00' })]);
    expect(orders).toEqual([{ twapId: 3, coin: 'BTC', isPerp: true, side: 'B', sz: 10, minutes: 60, startMs: Date.UTC(2026, 11, 6, 10, 16), user: '0xabc' }]);
  });

  it('leaves out a row that cannot be valued: no size, no minutes, no side, no wallet, no start', () => {
    const bad = [row({ twapId: 1, sz: 0 }), row({ twapId: 2, minutes: 0 }), row({ twapId: 3, side: 'X' }), row({ twapId: 4, user: undefined as unknown as string }), row({ twapId: 5, startTime: 'junk' })];
    expect(runningOrders([...bad, row({ twapId: 6 })]).orders.map((o) => o.twapId)).toEqual([6]);
  });

  it('lists the newest first, one row per TWAP id, and says when the cap cut the list', () => {
    const rows = [row({ twapId: 1, startTime: '2026-12-06T09:00:00' }), row({ twapId: 2, startTime: '2026-12-06T10:00:00' }), row({ twapId: 3, startTime: '2026-12-06T09:30:00' }), row({ twapId: 3, startTime: '2026-12-06T09:30:00' })];
    expect(runningOrders(rows).orders.map((o) => o.twapId)).toEqual([2, 3, 1]);
    expect(runningOrders(rows, 2)).toMatchObject({ complete: false });
    expect(runningOrders(rows, 2).orders.map((o) => o.twapId)).toEqual([2, 3]);
  });

  it('says the list is not complete when the source was cut at its row cap, as well as when its own cap cut it', () => {
    const cut = buildTwapView({ recent: [], running: [row({ twapId: 1 })], recentCut: false, runningCut: true, rowCap: 6_000, readAt: READ_AT });
    expect(cut).toMatchObject({ ordersComplete: false, runningComplete: false });
    expect(cut.orders).toHaveLength(1);
  });

  it('rides in the view, which still parses, and a copy written before the field existed parses with none', () => {
    const view = buildTwapView({ recent: [], running: recorded.running, recentCut: false, runningCut: false, rowCap: 6_000, readAt: READ_AT });
    expect(twapViewSchema.parse(view).orders).toHaveLength(12);
    expect(view.orders.filter((o) => !o.isPerp)).toHaveLength(4);
    expect(view.running).toBe(8); // the figure the Overview shows counts perpetual markets only: unchanged
    const { orders: _orders, ordersComplete: _complete, ...before } = view;
    expect(twapViewSchema.parse(before)).toMatchObject({ orders: [], ordersComplete: true });
  });
});
