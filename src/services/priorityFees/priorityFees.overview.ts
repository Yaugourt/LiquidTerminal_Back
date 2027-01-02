import { PRIORITY_FEES_CADENCE_MS, PRIORITY_FEES_GOSSIP_WINDOW_MS, PRIORITY_FEES_STALE_CADENCES, type PriorityFeesInput } from '../../constants/priorityFees';
import type { PerpsSource } from '../../contracts/perps/status';
import type { PfFill, PfPayer, PriorityFeesOverview } from '../../contracts/priorityFees/overview';
import { PRIORITY_FEES_REASON } from '../../contracts/priorityFees/status';
import type { PriorityFeesSeries } from '../../types/priorityFees.types';
import { blockNeedingAll, missingPart, type Part } from '../perps/perps.overview';
import { buildDays, gossipLiveData, summarizeCycles, type CandlesCopy, type DailyRow, type GossipHistoryCopy, type GossipLiveCopy, type Window7dCopy } from './priorityFees.inputs';

/*
 * The blocks of `GET /priority-fees/overview` from the copies of their inputs. Pure: no I/O, no clock but the one given.
 */

/** A copy of an input and when it was read upstream. */
export interface Copy<T> {
  readAt: number;
  data: T;
}

export interface PriorityFeesInputs {
  series24h: Copy<PriorityFeesSeries> | null;
  window7d: Copy<Window7dCopy> | null;
  daily: Copy<DailyRow[]> | null;
  candles: Copy<CandlesCopy> | null;
  payers24h: Copy<PfPayer[]> | null;
  payers7d: Copy<PfPayer[]> | null;
  /** The rankings of payers are switched off: their two blocks say so, whatever copy is given. */
  payersOff?: boolean;
  fills: Copy<PfFill[]> | null;
  gossipLive: Copy<GossipLiveCopy> | null;
  gossipHistory: Copy<GossipHistoryCopy> | null;
  now: number;
}

/** A copy as an input of a block: missing, `stale` past three of its cadences, or fine. */
function copyPart(copy: Copy<unknown> | null, input: PriorityFeesInput, missing: string, source: PerpsSource, now: number): Part {
  if (!copy) return missingPart(missing);
  const stale = now - copy.readAt > PRIORITY_FEES_CADENCE_MS[input] * PRIORITY_FEES_STALE_CADENCES;
  return { status: stale ? 'stale' : 'ok', readAt: copy.readAt, source: [source], reasons: stale ? [PRIORITY_FEES_REASON.COPY_STALE] : [] };
}

/** An optional input that is missing: the block is `partial` and says why. */
const lacking = (reason: string): Part[] => [missingPart(reason)];

export function buildPriorityFeesOverview(inputs: PriorityFeesInputs): PriorityFeesOverview {
  const { now } = inputs;
  const series = inputs.series24h;
  const seriesPart = copyPart(series, 'series24h', PRIORITY_FEES_REASON.WINDOW_24H_NO_DATA, 'hypedexer', now);
  const hypeUsd = series?.data.meta.hypeUsd ?? null;
  const pricePart = hypeUsd === null ? lacking(PRIORITY_FEES_REASON.PRICE_NO_DATA) : [];

  const window24h = blockNeedingAll(
    [seriesPart],
    () => {
      const s = (series as Copy<PriorityFeesSeries>).data;
      const starts = s.buckets.map((b) => b.start);
      const ends = s.buckets.map((b) => b.end);
      return {
        window: '24h' as const,
        from: starts.length ? Math.min(...starts) : s.meta.generatedAt - 24 * 3_600_000,
        to: ends.length ? Math.max(...ends) : s.meta.generatedAt,
        hype: s.totals.gas,
        fills: s.totals.fills,
        payers: s.totals.uniqueUsers,
        meanPerFill: s.totals.fills > 0 ? s.totals.avgGas : null,
        largestFill: s.totals.fills > 0 ? s.totals.maxGas : null,
        allFills: s.totals.allFills,
        allTraders: s.totals.allUsers,
        hypeUsd,
      };
    },
    [...(series && series.data.totals.allFills === null ? lacking(PRIORITY_FEES_REASON.DENOMINATORS_NO_DATA) : []), ...pricePart]
  );

  const w7 = inputs.window7d;
  const window7d = blockNeedingAll(
    [copyPart(w7, 'window7d', PRIORITY_FEES_REASON.WINDOW_7D_NO_DATA, 'hypedexer', now)],
    () => ({ window: '7d' as const, ...(w7 as Copy<Window7dCopy>).data, hypeUsd }),
    [...(w7 && w7.data.allFills === null ? lacking(PRIORITY_FEES_REASON.DENOMINATORS_NO_DATA) : []), ...pricePart]
  );

  const hourly = blockNeedingAll(
    [seriesPart],
    () => {
      const s = (series as Copy<PriorityFeesSeries>).data;
      return {
        slices: s.buckets.map((b) => ({ start: b.start, end: b.end, hype: b.gas, fills: b.fills })),
        expected: s.buckets.length + s.meta.missingBuckets,
        answered: s.buckets.length,
        hypeUsd,
      };
    },
    series && series.data.meta.missingBuckets > 0 ? lacking(PRIORITY_FEES_REASON.SLICES_MISSING) : []
  );

  const candles = inputs.candles;
  const daily = blockNeedingAll(
    [copyPart(inputs.daily, 'daily', PRIORITY_FEES_REASON.DAILY_NO_DATA, 'hypedexer', now)],
    () => ({ days: buildDays(inputs.daily as Copy<DailyRow[]>, candles) }),
    candles ? [copyPart(candles, 'candles', PRIORITY_FEES_REASON.CANDLES_NO_DATA, 'hyperliquid', now)] : lacking(PRIORITY_FEES_REASON.CANDLES_NO_DATA)
  );

  const payers = (copy: Copy<PfPayer[]> | null, window: '24h' | '7d') => {
    const part = inputs.payersOff ? missingPart(PRIORITY_FEES_REASON.PAYERS_OFF) : copyPart(copy, window === '24h' ? 'payers24h' : 'payers7d', PRIORITY_FEES_REASON.PAYERS_NO_DATA, 'hypedexer', now);
    return blockNeedingAll([part], () => ({ window, rows: (copy as Copy<PfPayer[]>).data, limit: 100 }));
  };

  const fills = blockNeedingAll(
    [copyPart(inputs.fills, 'fills', PRIORITY_FEES_REASON.FILLS_NO_DATA, 'hypedexer', now)],
    () => ({ rows: (inputs.fills as Copy<PfFill[]>).data, hypeUsd }),
    pricePart
  );

  const gossipLive = blockNeedingAll([copyPart(inputs.gossipLive, 'gossipLive', PRIORITY_FEES_REASON.GOSSIP_LIVE_NO_DATA, 'hyperliquid', now)], () => gossipLiveData((inputs.gossipLive as Copy<GossipLiveCopy>).data));

  const history = inputs.gossipHistory;
  const summary = history ? summarizeCycles(history.data, now) : null;
  const historyPart = summary === null ? missingPart(PRIORITY_FEES_REASON.GOSSIP_HISTORY_NO_DATA) : copyPart(history, 'gossipHistory', PRIORITY_FEES_REASON.GOSSIP_HISTORY_NO_DATA, 'hypedexer', now);
  // Two cadences of slack: the first auction of a full day starts a few minutes after `now - 24 h`.
  const short = summary !== null && summary.from > now - PRIORITY_FEES_GOSSIP_WINDOW_MS + 2 * PRIORITY_FEES_CADENCE_MS.gossipHistory;
  const gossipCycles = blockNeedingAll([historyPart], () => summary as NonNullable<typeof summary>, short ? lacking(PRIORITY_FEES_REASON.GOSSIP_HISTORY_SHORT) : []);

  return {
    window24h,
    window7d,
    hourly,
    daily,
    payers24h: payers(inputs.payers24h, '24h'),
    payers7d: payers(inputs.payers7d, '7d'),
    fills,
    gossipLive,
    gossipCycles,
  };
}

/** Whether any block has data: an answer with none is a 503. */
export function hasPriorityFeesData(overview: PriorityFeesOverview): boolean {
  return Object.values(overview).some((b) => b.data !== null);
}
