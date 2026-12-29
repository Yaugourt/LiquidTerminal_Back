/**
 * SYNTHETIC day-end rows of the hourly table for the tests of `GET /hip3/share`: a handful of made-up markets with a
 * constant volume and open interest each, so that the true share of every day is known exactly and any difference an
 * answer shows can only come from what the table covers. No figure here was measured.
 */
import type { DayEndMarket } from '../../../src/repositories/prisma/perp-market-hourly.repository';
import type { CategoriesView } from '../../../src/services/perps/perps.reference';

export const DAY = 86_400_000;
/** 2026-12-29 12:00 UTC: yesterday is the 28th, the last complete day. */
export const NOW = Date.UTC(2026, 11, 29, 12);
export const YESTERDAY = Date.UTC(2026, 11, 28);
/** The hour label that stands for a day. */
export const dayEndHour = (day: number): number => day + 23 * 3_600_000;

export interface MarketSpec {
  id: string;
  volume: number;
  oi: number;
}

/** Three native markets, three of one DEX, two of another. HIP-3 is 400 of 1,400 of volume and 300 of 900 of open interest. */
export const MARKETS: readonly MarketSpec[] = [
  { id: 'BTC', volume: 700, oi: 400 },
  { id: 'ETH', volume: 290, oi: 190 },
  { id: 'TINY', volume: 10, oi: 10 },
  { id: 'xyz:SPX', volume: 200, oi: 150 },
  { id: 'xyz:GOLD', volume: 100, oi: 80 },
  { id: 'xyz:DUST', volume: 2, oi: 1 },
  { id: 'km:OIL', volume: 68, oi: 49 },
  { id: 'km:EUR', volume: 30, oi: 20 },
];

export const TRUE_VOLUME_SHARE = 400 / 1_400;
export const TRUE_OI_SHARE = 300 / 900;

/** `days` day-end rows per market ending yesterday, without the (market, day) pairs `dropped` says, `day` 0 being the oldest. */
export function shareRows(days: number, dropped: (market: string, day: number) => boolean = () => false, markets: readonly MarketSpec[] = MARKETS): DayEndMarket[] {
  return markets.flatMap((market) => {
    const kept: number[] = [];
    for (let index = 0; index < days; index++) if (!dropped(market.id, index)) kept.push(index);
    if (kept.length === 0) return [];
    return [
      {
        market: market.id,
        dex: market.id.includes(':') ? market.id.split(':')[0] : '',
        hours: kept.map((index) => dayEndHour(YESTERDAY - (days - 1 - index) * DAY)),
        volumeUsd: kept.map(() => market.volume),
        oiUsd: kept.map(() => market.oi),
      },
    ];
  });
}

/** `xyz:GOLD`, `km:OIL` and `km:EUR` have a category; `xyz:DUST` has none; `xyz:SPX` is an index. */
export const categoriesView = (readAt: number = NOW - 60_000): CategoriesView => ({
  categories: new Map([
    ['xyz:SPX', 'indices'],
    ['xyz:GOLD', 'commodities'],
    ['km:OIL', 'commodities'],
    ['km:EUR', 'fx'],
  ]),
  readAt,
  sources: ['hyperliquid'],
});
