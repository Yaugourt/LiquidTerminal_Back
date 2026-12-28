/** What the loop derives from the lists and the states, without any I/O. */
import { POSITIONING_COIN_MAX_LENGTH } from '../../../src/constants/perps.positioning';
import { coinHourRows, memberRow, memberRows, nativeVolumeOf, openPositions, pickCohort } from '../../../src/services/positioning/positioning.derive';
import { TOP_BY_RESULT, TOP_BY_VOLUME, address, state, trader } from '../../fixtures/perps/positioning-inputs';

describe('pickCohort', () => {
  it('leaves out a wallet known to have no native volume, keeps one the map does not hold, and fills the cap with the next', () => {
    const volume = [trader(address(1)), trader(address(2)), trader(address(3))];
    const result = [trader(address(4))];
    const native = new Map([[address(1), 0], [address(2), 5_000]]);
    expect(pickCohort(volume, result, 3, native).map((p) => p.address)).toEqual([address(2), address(3), address(4)]);
    expect(pickCohort(volume, result, 3).map((p) => p.address)).toEqual([address(1), address(2), address(3)]);
  });

  it('takes the volume list first, then the result list, each address once in lower case, up to the cap', () => {
    const picks = pickCohort(TOP_BY_VOLUME, TOP_BY_RESULT, 80);
    expect(picks.length).toBeLessThanOrEqual(80);
    expect(picks.length).toBeGreaterThan(50);
    expect(picks.slice(0, 50).map((p) => p.address)).toEqual(TOP_BY_VOLUME.map((t) => t.user.toLowerCase()));
    expect(new Set(picks.map((p) => p.address)).size).toBe(picks.length);
    expect(picks.every((p) => p.address === p.address.toLowerCase())).toBe(true);
  });

  it('stops at the cap, counting an address on both lists once', () => {
    const volume = [trader(address(1)), trader(address(2)), trader(address(3))];
    const result = [trader(address(2).toUpperCase().replace('0X', '0x')), trader(address(4)), trader(address(5))];
    expect(pickCohort(volume, result, 4).map((p) => p.address)).toEqual([address(1), address(2), address(3), address(4)]);
    expect(pickCohort(volume, result, 1).map((p) => p.address)).toEqual([address(1)]);
    expect(pickCohort(volume, result, 0).map((p) => p.address)).toEqual([address(1)]);
  });

  it('says which list(s) an address is on, even when the cap cut the other list short of it', () => {
    const volume = [trader(address(1)), trader(address(2))];
    const result = [trader(address(2)), trader(address(3))];
    const picks = new Map(pickCohort(volume, result, 3).map((p) => [p.address, p.pickedBy]));
    expect(picks.get(address(1))).toBe('volume');
    expect(picks.get(address(2))).toBe('both');
    expect(picks.get(address(3))).toBe('result');
    // cap 2: address 3 is not in; address 2 is still on both lists
    expect(pickCohort(volume, result, 2).find((p) => p.address === address(2))?.pickedBy).toBe('both');
  });

  it('keeps the figures of the first list the address is on, null for a figure that is not a number', () => {
    const picks = pickCohort([trader(address(1), { totalVolume: 5, totalPnl: -3, winRate: 0.25, tradeCount: 9 })], [trader(address(2), { totalPnl: Number.NaN })], 10);
    expect(picks[0]).toMatchObject({ volume24hUsd: 5, pnl24hUsd: -3, winRate24h: 0.25, trades24h: 9 });
    expect(picks[1].pnl24hUsd).toBeNull();
  });

  it('skips a row with no address', () => {
    expect(pickCohort([trader(''), trader(address(1))], [], 10).map((p) => p.address)).toEqual([address(1)]);
  });
});

describe('openPositions', () => {
  it('keeps the positions with a size and a notional, long above zero and short below', () => {
    const positions = openPositions(state([['BTC', 2, 100], ['ETH', -1, 50], ['SOL', 0, 30], ['DOGE', 5, 0], ['XRP', Number.NaN, 5]]));
    expect(positions).toEqual([{ coin: 'BTC', long: true, notional: 100 }, { coin: 'ETH', long: false, notional: 50 }]);
  });

  it('is empty for a state with no position list', () => {
    expect(openPositions({})).toEqual([]);
  });
});

describe('memberRow', () => {
  const pick = pickCohort([trader(address(1), { totalVolume: 10, totalPnl: 1, winRate: 1, tradeCount: 2 })], [], 5)[0];

  it('sums the sides, counts the positions and keeps the three largest', () => {
    const row = memberRow(pick, state([['BTC', 1, 400], ['ETH', -1, 300], ['SOL', 1, 200], ['DOGE', -1, 100]]));
    expect(row).toMatchObject({ address: address(1), pickedBy: 'volume', grossNotional: 1000, longNotional: 600, shortNotional: 400, netNotional: 200, positions: 4, volume24hUsd: 10, pnl24hUsd: 1, winRate24h: 1, trades24h: 2 });
    expect(row.topCoins).toEqual([{ coin: 'BTC', notional: 400, side: 'long' }, { coin: 'ETH', notional: 300, side: 'short' }, { coin: 'SOL', notional: 200, side: 'long' }]);
  });

  it('gives no account value (the main perps account alone says nothing of the wallet), and zeros for a flat wallet', () => {
    const row = memberRow(pick, state([]));
    expect(row).not.toHaveProperty('accountValueUsd');
    expect(row).toMatchObject({ grossNotional: 0, positions: 0, topCoins: [] });
  });

  it('agrees with the aggregate on what an open position is: the members sum to the book', () => {
    const states = [state([['BTC', 1, 100], ['ETH', -1, 50]]), state([['BTC', -1, 30], ['SOL', 0, 10]])];
    const rows = memberRows(states.map((s, i) => ({ pick: pickCohort([trader(address(i + 1))], [], 5)[0], state: s })));
    expect(rows.reduce((sum, row) => sum + row.longNotional, 0)).toBe(100);
    expect(rows.reduce((sum, row) => sum + row.shortNotional, 0)).toBe(80);
  });

  it('orders by exposure, the larger first, ties by address', () => {
    const picks = [1, 2, 3].map((n) => pickCohort([trader(address(n))], [], 5)[0]);
    const rows = memberRows([
      { pick: picks[2], state: state([['BTC', 1, 10]]) },
      { pick: picks[0], state: state([['BTC', 1, 10]]) },
      { pick: picks[1], state: state([['BTC', 1, 99]]) },
    ]);
    expect(rows.map((row) => row.address)).toEqual([address(2), address(1), address(3)]);
  });
});

describe('coinHourRows', () => {
  const coin = (name: string, traderCount: number) => ({ coin: name, longNotional: 10, shortNotional: 5, netNotional: 5, longCount: traderCount, shortCount: 0, traderCount });

  it('keeps the coins with at least three wallets and no other', () => {
    const rows = coinHourRows({ coins: [coin('BTC', 3), coin('ETH', 2), coin('SOL', 1), coin('HYPE', 40)] });
    expect(rows.map((row) => row.coin)).toEqual(['BTC', 'HYPE']);
    expect(rows[0]).toEqual({ coin: 'BTC', longNotional: 10, shortNotional: 5, longCount: 3, shortCount: 0, traderCount: 3 });
  });

  it('keeps 139 of the 177 coins of the recorded reading', () => {
    const recorded = require('../../fixtures/perps/positioning-aggregate-2026-12-07.json') as { coins: Array<ReturnType<typeof coin>> };
    expect(recorded.coins).toHaveLength(177);
    expect(coinHourRows(recorded)).toHaveLength(139);
  });

  it('leaves out a name that does not fit the column rather than failing the batch', () => {
    expect(coinHourRows({ coins: [coin('X'.repeat(POSITIONING_COIN_MAX_LENGTH + 1), 9), coin('X'.repeat(POSITIONING_COIN_MAX_LENGTH), 9)] })).toHaveLength(1);
  });
});

describe('nativeVolumeOf', () => {
  it('adds the coins of the main DEX only: not a HIP-3 coin, a spot pair or an outcome', () => {
    const rows = [
      { coin: 'BTC', total_volume: 100 },
      { coin: 'xyz:XYZ100', total_volume: 1_000 },
      { coin: '@107', total_volume: 10 },
      { coin: 'PURR/USDC', total_volume: 10 },
      { coin: '#5', total_volume: 10 },
      { coin: 'ETH', total_volume: 50 },
      { coin: 'SOL', total_volume: Number.NaN },
    ];
    expect(nativeVolumeOf(rows)).toBe(150);
    expect(nativeVolumeOf({ data: rows })).toBe(150);
  });

  it('says 0 for a wallet that traded HIP-3 alone, and null for an answer that is not a list', () => {
    expect(nativeVolumeOf([{ coin: 'xyz:SP500', total_volume: 9 }])).toBe(0);
    expect(nativeVolumeOf([])).toBe(0);
    expect(nativeVolumeOf('nope')).toBeNull();
    expect(nativeVolumeOf(null)).toBeNull();
  });
});
