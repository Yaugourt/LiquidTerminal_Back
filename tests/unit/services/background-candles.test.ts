import { backgroundCandles, CandlesDeferred } from '../../../src/services/candles/background-candles';
import { HyperliquidBudgetError } from '../../../src/utils/hyperliquid-weight-budget';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const reader = (hasRoom: boolean, read: () => Promise<never[]>) => {
  const candleSnapshotOnce = jest.fn(read);
  return { candleSnapshotOnce, candles: backgroundCandles('1h', () => hasRoom, () => ({ candleSnapshotOnce })) };
};

describe('the candles of a background job', () => {
  it('are asked once, at the interval of the job', async () => {
    const { candles, candleSnapshotOnce } = reader(true, async () => []);
    await expect(candles('@107', 1, 2)).resolves.toEqual([]);
    expect(candleSnapshotOnce.mock.calls).toEqual([['@107', 1, 2, '1h']]);
  });

  it('are not asked while the minute has no room', async () => {
    const { candles, candleSnapshotOnce } = reader(false, async () => []);
    await expect(candles('@107', 1, 2)).rejects.toBeInstanceOf(CandlesDeferred);
    expect(candleSnapshotOnce).not.toHaveBeenCalled();
  });

  it('are deferred when the weight budget sends nothing, and failed when the read is not answered', async () => {
    await expect(reader(true, async () => Promise.reject(new HyperliquidBudgetError('no room'))).candles('@107', 1, 2)).rejects.toBeInstanceOf(CandlesDeferred);
    await expect(reader(true, async () => Promise.reject(new Error('500'))).candles('@107', 1, 2)).rejects.toThrow('500');
  });
});
