/**
 * The memo behind the inputs of the Traders section: what a failed read serves, and how often it is tried again.
 */
import { Memo } from '../../../src/services/traders/traders.memo';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const T0 = Date.UTC(2027, 0, 1, 12);

describe('Memo', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(T0));
  afterEach(() => jest.useRealTimers());

  it('keeps a read for its time, an empty list included', async () => {
    const memo = new Memo<number[]>('test', 1_000);
    const read = jest.fn(async () => []);
    expect(await memo.get(read)).toEqual([]);
    expect(await memo.get(read)).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('answers null, not an empty list, when the read fails and nothing is held, and the last good read otherwise', async () => {
    const memo = new Memo<number[]>('test', 1_000);
    const fail = async (): Promise<number[]> => {
      throw new Error('down');
    };
    expect(await memo.get(fail)).toBeNull();
    expect(await memo.get(async () => [1])).toEqual([1]);
    jest.setSystemTime(T0 + 2_000);
    expect(await memo.get(fail)).toEqual([1]);
  });

  it('does not run a read that just failed once per request', async () => {
    const memo = new Memo<number[]>('test', 300_000, 60_000);
    const fail = jest.fn(async (): Promise<number[]> => {
      throw new Error('down');
    });
    for (let i = 0; i < 20; i += 1) expect(await memo.get(fail)).toBeNull();
    expect(fail).toHaveBeenCalledTimes(1);
    jest.setSystemTime(T0 + 60_001);
    expect(await memo.get(async () => [2])).toEqual([2]);
  });
});
