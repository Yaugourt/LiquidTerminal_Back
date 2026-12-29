import { POSITIONING_STALE_AFTER_S } from '../../constants/perps.positioning';
import { EXPOSURE_DISTANCE_BUCKETS, EXPOSURE_DISTANCE_MAX, EXPOSURE_LEVERAGE_BUCKETS } from '../../constants/traders.exposure';
import type { Block } from '../../contracts/perps/overview';
import type { ExposureDistance, ExposureFunding, ExposureGlance, ExposureLeverage, ExposureMargin, ExposureMarkets, ExposurePositionRow, ExposurePositions, PositionCopy, PositionsCopy, TradersExposure } from '../../contracts/traders/exposure';
import { TRADERS_REASON } from '../../contracts/traders/status';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { NATIVE_STALE_AFTER_MS } from '../perps/perps.health';
import { ageStatus } from '../perps/perps.reference';
import { liquidatedPart, marksOf } from './traders.overview';
import type { FileRead, LiquidatedRead, RatesRead, VaultsRead } from './traders.reads';

/*
 * The blocks of `GET /traders/exposure`, built from the positions copy the positioning loop keeps, our liquidation
 * table, the current funding rates, and (for the marks beside an address) the ranking file and the vault list. Pure: no I/O, no clock but the one
 * given. A mark price is value over size of the same state, never another reading.
 */

export interface TradersExposureInput {
  positions: PositionsCopy | null;
  liquidated: LiquidatedRead | null;
  file: FileRead | null;
  vaults: VaultsRead | null;
  rates: RatesRead | null;
  now: number;
}

export function positionsPart(copy: PositionsCopy | null, now: number): Part {
  if (!copy) return missingPart(TRADERS_REASON.POSITIONS_NO_COPY);
  const status = ageStatus(copy.readAt, now, POSITIONING_STALE_AFTER_S * 1000);
  return { status, readAt: copy.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [TRADERS_REASON.POSITIONS_STALE] : [] };
}

function ratesPart(rates: RatesRead | null, now: number): Part {
  if (!rates) return missingPart(TRADERS_REASON.RATES_NO_COPY);
  const stale = rates.readAt !== null && now - rates.readAt > NATIVE_STALE_AFTER_MS;
  return { status: stale ? 'stale' : 'ok', readAt: rates.readAt, source: ['hyperliquid'], reasons: stale ? [TRADERS_REASON.RATES_STALE] : [] };
}

const vaultsOptional = (vaults: VaultsRead | null): Part => (vaults ? { status: 'ok', readAt: vaults.readAt, source: ['hyperliquid'], reasons: [] } : missingPart(TRADERS_REASON.VAULTS_NO_COPY));
const fileOptional = (file: FileRead | null): Part => (file ? { status: 'ok', readAt: file.readAt, source: ['hyperliquid'], reasons: [] } : missingPart(TRADERS_REASON.FILE_NO_COPY));

/** Every open position of the copy, flattened. */
const flat = (copy: PositionsCopy) => copy.rows.flatMap((row) => row.positions.map((position) => ({ address: row.address, readAt: row.readAt, position })));

/** Mark price of a position: value over size of the same state. */
export const markOf = (position: PositionCopy): number => position.value / position.size;

/**
 * Signed distance from the mark to the liquidation price, on the side the position loses on, as a fraction of the mark
 * (negative: the price is already past the mark). Null without a liquidation price: never 0.
 */
export function distanceOf(position: PositionCopy): number | null {
  if (position.liquidationPx === null) return null;
  const mark = markOf(position);
  return position.side === 'long' ? (mark - position.liquidationPx) / mark : (position.liquidationPx - mark) / mark;
}

/** The median of `values` (the middle one, the mean of the two middle ones when even); null when empty. */
export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const asc = [...values].sort((a, b) => a - b);
  return asc.length % 2 === 1 ? asc[(asc.length - 1) / 2] : (asc[asc.length / 2 - 1] + asc[asc.length / 2]) / 2;
}

/** The first value whose running weight reaches half of the total weight, values ascending; null when empty or weightless. */
export function weightedMedianOf(items: ReadonlyArray<{ value: number; weight: number }>): number | null {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  if (items.length === 0 || !(total > 0)) return null;
  let running = 0;
  for (const item of [...items].sort((a, b) => a.value - b.value)) {
    running += item.weight;
    if (running >= total / 2) return item.value;
  }
  return null;
}

function glanceData(copy: PositionsCopy): ExposureGlance {
  const all = flat(copy);
  const longs = all.filter((entry) => entry.position.side === 'long');
  const shorts = all.filter((entry) => entry.position.side === 'short');
  const sum = (list: typeof all) => list.reduce((total, entry) => total + entry.position.value, 0);
  const top = all.reduce<(typeof all)[number] | null>((best, entry) => (best === null || entry.position.value > best.position.value ? entry : best), null);
  return {
    cohortSize: copy.cohortSize,
    addressesRead: copy.rows.length,
    withPosition: copy.rows.filter((row) => row.positions.length > 0).length,
    longPositions: longs.length,
    shortPositions: shorts.length,
    longValue: sum(longs),
    shortValue: sum(shorts),
    largest: top ? { coin: top.position.coin, side: top.position.side, value: top.position.value } : null,
  };
}

function leverageData(copy: PositionsCopy): ExposureLeverage {
  const all = flat(copy).map((entry) => entry.position);
  return {
    median: medianOf(all.map((p) => p.leverage.value)),
    weightedMedian: weightedMedianOf(all.map((p) => ({ value: p.leverage.value, weight: p.value }))),
    buckets: EXPOSURE_LEVERAGE_BUCKETS.map((bucket) => {
      const inside = all.filter((p) => p.leverage.value >= bucket.min && (bucket.max === null || p.leverage.value < bucket.max + 1));
      return { key: bucket.key, min: bucket.min, max: bucket.max, value: inside.reduce((s, p) => s + p.value, 0), positions: inside.length };
    }),
  };
}

function marginData(copy: PositionsCopy): ExposureMargin {
  const all = flat(copy).map((entry) => entry.position);
  const of = (type: 'cross' | 'isolated') => {
    const inside = all.filter((p) => p.leverage.type === type);
    return { value: inside.reduce((s, p) => s + p.value, 0), positions: inside.length };
  };
  return { cross: of('cross'), isolated: of('isolated') };
}

function distanceData(copy: PositionsCopy): ExposureDistance {
  const buckets = EXPOSURE_DISTANCE_BUCKETS.map((b) => ({ key: b.key, min: b.min, max: b.max, value: 0, positions: 0 }));
  let noPrice = 0;
  let above = 0;
  let pastMark = 0;
  for (const { position } of flat(copy)) {
    const distance = distanceOf(position);
    if (distance === null) noPrice += 1;
    else if (distance < 0) pastMark += 1;
    else if (distance > EXPOSURE_DISTANCE_MAX) above += 1;
    else {
      // A distance of exactly 100 % belongs to the last bucket.
      const bucket = buckets.find((b) => distance < b.max) ?? buckets[buckets.length - 1];
      bucket.value += position.value;
      bucket.positions += 1;
    }
  }
  return { counted: buckets.reduce((s, b) => s + b.positions, 0), buckets, noPrice, above, pastMark };
}

function positionsData(copy: PositionsCopy, input: Pick<TradersExposureInput, 'file' | 'vaults'>): ExposurePositions {
  const wallets: ExposurePositions['wallets'] = [];
  const index = new Map<string, number>();
  const rows: ExposurePositionRow[] = [];
  const sorted = flat(copy).sort((a, b) => b.position.value - a.position.value || (a.address < b.address ? -1 : a.address > b.address ? 1 : a.position.coin.localeCompare(b.position.coin)));
  for (const { address, readAt, position } of sorted) {
    let wallet = index.get(address);
    if (wallet === undefined) {
      wallet = wallets.length;
      index.set(address, wallet);
      wallets.push({ address, readAt, ...marksOf(address, input) });
    }
    rows.push({
      wallet,
      coin: position.coin,
      side: position.side,
      size: position.size,
      value: position.value,
      leverage: position.leverage.value,
      margin: position.leverage.type,
      entryPx: position.entryPx,
      unrealizedPnl: position.unrealizedPnl,
      liquidationPx: position.liquidationPx,
      markPx: markOf(position),
      distance: distanceOf(position),
      marginUsed: position.marginUsed,
    });
  }
  return { wallets, rows };
}

function marketsData(copy: PositionsCopy): ExposureMarkets {
  const byCoin = new Map<string, { value: number; longValue: number; shortValue: number; longs: number; shorts: number; largest: number; wallets: Set<string> }>();
  for (const { address, position } of flat(copy)) {
    let row = byCoin.get(position.coin);
    if (!row) {
      row = { value: 0, longValue: 0, shortValue: 0, longs: 0, shorts: 0, largest: 0, wallets: new Set() };
      byCoin.set(position.coin, row);
    }
    row.value += position.value;
    if (position.side === 'long') {
      row.longValue += position.value;
      row.longs += 1;
    } else {
      row.shortValue += position.value;
      row.shorts += 1;
    }
    row.largest = Math.max(row.largest, position.value);
    row.wallets.add(address);
  }
  const rows = [...byCoin.entries()]
    .map(([coin, row]) => ({
      coin,
      value: row.value,
      longValue: row.longValue,
      shortValue: row.shortValue,
      longShare: row.value > 0 ? row.longValue / row.value : null,
      longs: row.longs,
      shorts: row.shorts,
      largestShare: row.value > 0 ? row.largest / row.value : null,
      wallets: row.wallets.size,
    }))
    .sort((a, b) => b.value - a.value || a.coin.localeCompare(b.coin));
  const total = rows.reduce((s, r) => s + r.value, 0);
  const topTen = rows.slice(0, 10).reduce((s, r) => s + r.value, 0);
  return {
    markets: rows.length,
    topTenShare: rows.length > 10 && total > 0 ? topTen / total : null,
    largest: rows.length > 0 ? { coin: rows[0].coin, value: rows[0].value } : null,
    singleAddress: rows.filter((r) => r.wallets === 1).length,
    rows,
  };
}

/** Dollars an hour each position receives (above 0) or pays (under 0) at the current rate: longs pay shorts when the rate is above 0. */
function fundingData(copy: PositionsCopy, rates: RatesRead): ExposureFunding {
  const byCoin = new Map<string, ExposureFunding['rows'][number]>();
  const total = { received: 0, paid: 0, net: 0, value: 0, noRate: 0, walletsReceiving: 0, walletsPaying: 0 };
  for (const { positions } of copy.rows) {
    let wallet = 0;
    for (const position of positions) {
      const rate = rates.byCoin.get(position.coin);
      if (rate === undefined) {
        total.noRate += 1;
        continue;
      }
      const row = byCoin.get(position.coin) ?? { coin: position.coin, rate, received: 0, paid: 0, net: 0 };
      byCoin.set(position.coin, row);
      const usd = position.value * rate * (position.side === 'long' ? -1 : 1);
      row[usd > 0 ? 'received' : 'paid'] += usd;
      row.net += usd;
      total.value += position.value;
      wallet += usd;
    }
    if (wallet > 0) total.walletsReceiving += 1;
    else if (wallet < 0) total.walletsPaying += 1;
  }
  const rows = [...byCoin.values()].sort((a, b) => b.received - b.paid - (a.received - a.paid) || a.coin.localeCompare(b.coin));
  for (const row of rows) {
    total.received += row.received;
    total.paid += row.paid;
    total.net += row.net;
  }
  return { ...total, rows };
}

/** An address list's time is the time of its rows, not of the optional marks beside them. */
function timedBy<T>(primary: Part, built: Block<T>): Block<T> {
  return built.data === null ? built : { ...built, readAt: primary.readAt };
}

/** The Traders Exposure for the reads given. */
export function buildTradersExposure(input: TradersExposureInput): TradersExposure {
  const part = positionsPart(input.positions, input.now);
  const data = <T>(build: (copy: PositionsCopy) => T) => blockNeedingAll([part], () => build(required(input.positions)));
  return {
    glance: data(glanceData),
    leverage: data(leverageData),
    margin: data(marginData),
    distance: data(distanceData),
    positions: timedBy(part, blockNeedingAll([part], () => positionsData(required(input.positions), input), [vaultsOptional(input.vaults), fileOptional(input.file)])),
    markets: data(marketsData),
    funding: blockNeedingAll([part, ratesPart(input.rates, input.now)], () => fundingData(required(input.positions), required(input.rates))),
    liquidated: blockNeedingAll([liquidatedPart(input.liquidated, input.now)], () => {
      const { counts } = required(input.liquidated);
      return { hours: required(input.liquidated).hours, events: counts.events, longs: counts.longs, shorts: counts.shorts, notional: counts.notional, largest: counts.largest, wallets: counts.wallets, walletsRepeat: counts.walletsRepeat };
    }),
  };
}

/** True when at least one block has data: otherwise the route answers 503 and the client asks again. */
export const hasExposureData = (answer: TradersExposure): boolean => Object.values(answer).some((entry) => entry.data !== null);
