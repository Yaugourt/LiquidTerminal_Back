import {
  HIP4_CALIBRATION_BUCKETS,
  HIP4_CALIBRATION_LOOKBACK_MS,
  HIP4_CALIBRATION_MARK_MS,
  HIP4_CALIBRATION_MIN_PER_POINT,
  HIP4_CALIBRATION_PAGE,
  HIP4_CALIBRATION_STALE_MS,
} from '../../constants/hip4.calibration';
import { HIP4_CALIBRATION_REASON, type Hip4Calibration, type Hip4CalibrationData } from '../../contracts/hip4/calibration';
import type { Hip4FillLine } from '../../contracts/hip4/fills';
import type { Hip4SettledRow } from '../../contracts/hip4/settled';
import { NO_TRIES, type PaidTries } from '../../utils/paid-read-guard';
import { hip4LineFromRest } from './hip4.fill-lines';

/*
 * The calibration of the settled outcomes, pure: who is to be read, what a read gives, and the answer.
 */

/** What is kept of an outcome read once. `p`: the odds of its first side at the mark, null when it is left out. */
export interface Hip4CalibrationSeen {
  p: number | null;
  /** 1: the first side came true. */
  w: 0 | 1;
  /** Its closing time. */
  at: number;
  why?: 'no_trade' | 'unread';
}

export interface Hip4CalibrationStore {
  seen: Record<string, Hip4CalibrationSeen>;
  /** Calls made for an outcome that is not in `seen`. */
  attempts: Record<string, number>;
  skipped: { fraction: number; noClosingTime: number; settledBefore: number };
  pending: number;
  tries: PaidTries;
  /** Answers refused one after the other. */
  refusals: number;
  stopped: boolean;
  readAt: number | null;
}

export const emptyCalibrationStore = (): Hip4CalibrationStore => ({
  seen: {},
  attempts: {},
  skipped: { fraction: 0, noClosingTime: 0, settledBefore: 0 },
  pending: 0,
  tries: NO_TRIES,
  refusals: 0,
  stopped: false,
  readAt: null,
});

/** The moment the odds of an outcome are read at. */
export const markOf = (closesAt: number): number => closesAt - HIP4_CALIBRATION_MARK_MS;

export type Hip4Askable = Hip4SettledRow & { closesAt: number };

/**
 * The outcomes a read can answer for, the latest closed first, and the count of those it cannot. Nothing is paid for these:
 * a result between Yes and No, no closing time, or already settled at the moment the odds are read at.
 *
 * Once the hourly store of the mids (`hip4_mid_hourly`, one row an outcome and hour) is in, an outcome whose mark it covers
 * takes its odds from that table and is not to be asked here: that is where it takes over, at 0 credits.
 */
export function sortOutcomes(rows: readonly Hip4SettledRow[]): { askable: Hip4Askable[]; skipped: Hip4CalibrationStore['skipped'] } {
  const askable: Hip4Askable[] = [];
  const skipped = { fraction: 0, noClosingTime: 0, settledBefore: 0 };
  for (const row of rows) {
    if (row.result.kind === 'fraction') skipped.fraction++;
    else if (row.closesAt === null) skipped.noClosingTime++;
    else if (row.settledAt - row.uncertaintyMs < markOf(row.closesAt)) skipped.settledBefore++;
    else askable.push(row as Hip4Askable);
  }
  return { askable: askable.sort((a, b) => b.closesAt - a.closesAt || b.outcomeId - a.outcomeId), skipped };
}

export type Hip4OddsRead = { kind: 'odds'; p: number } | { kind: 'no_trade' } | { kind: 'refused'; why: string };

const refused = (why: string): Hip4OddsRead => ({ kind: 'refused', why });

/**
 * The odds of the first side from an answer of `/hip4/fills` asked for `[mark - lookback, mark]`. The order of the rows of
 * that route is not verified, so it is not trusted: every row has to be of the outcome asked and inside the window, and the
 * last trade has to be provably in the answer. Under a full page the answer is the whole window, whatever its order. A full
 * page is taken only when its times go down (newest first), which a page of the oldest rows would not.
 *
 * A split, a merge and a negate are conversions at a set price, never odds. A price of the second side is 1 minus that of
 * the first. Several trades of the last instant are weighted by their size.
 */
export function readOdds(payload: unknown, outcomeId: number, mark: number): Hip4OddsRead {
  if (!Array.isArray(payload)) return refused('not a list');
  if (payload.length > HIP4_CALIBRATION_PAGE) return refused('more rows than asked');
  const lines: Hip4FillLine[] = [];
  for (const row of payload) {
    const line = hip4LineFromRest(row);
    if (!line) return refused('a row that cannot be read');
    if (line.outcomeId !== outcomeId) return refused('a row of another outcome');
    if (line.time > mark || line.time < mark - HIP4_CALIBRATION_LOOKBACK_MS) return refused('a row outside the window');
    lines.push(line);
  }
  if (lines.length === HIP4_CALIBRATION_PAGE) {
    if (lines.some((line, i) => i > 0 && line.time > lines[i - 1].time)) return refused('a full page that is not newest first');
    if (lines[0].time === lines[lines.length - 1].time) return refused('a full page whose order cannot be told');
  }
  const trades = lines.filter((line) => line.kind === 'trade' && line.px >= 0 && line.px <= 1 && line.sz > 0);
  if (trades.length === 0) return { kind: 'no_trade' };
  const last = Math.max(...trades.map((line) => line.time));
  let sum = 0;
  let size = 0;
  for (const line of trades) {
    if (line.time !== last) continue;
    sum += (line.outcomeSide === 0 ? line.px : 1 - line.px) * line.sz;
    size += line.sz;
  }
  // Rounded, or 1 - 0.9 falls under the group that starts at 0.1.
  return { kind: 'odds', p: Math.round((sum / size) * 1e6) / 1e6 };
}

export function calibrationData(store: Hip4CalibrationStore): Hip4CalibrationData {
  const groups = Array.from({ length: HIP4_CALIBRATION_BUCKETS }, () => ({ questions: 0, cameTrue: 0, odds: 0 }));
  const left = { noTrade: 0, unread: 0, ...store.skipped };
  let [from, to] = [Infinity, -Infinity];
  for (const seen of Object.values(store.seen)) {
    if (seen.p === null) {
      left[seen.why === 'no_trade' ? 'noTrade' : 'unread']++;
      continue;
    }
    const group = groups[Math.min(HIP4_CALIBRATION_BUCKETS - 1, Math.floor(seen.p * HIP4_CALIBRATION_BUCKETS))];
    group.questions++;
    group.cameTrue += seen.w;
    group.odds += seen.p;
    from = Math.min(from, seen.at);
    to = Math.max(to, seen.at);
  }
  return {
    markMs: HIP4_CALIBRATION_MARK_MS,
    lookbackMs: HIP4_CALIBRATION_LOOKBACK_MS,
    minPerPoint: HIP4_CALIBRATION_MIN_PER_POINT,
    questions: groups.reduce((sum, group) => sum + group.questions, 0),
    buckets: groups.map((group, i) => ({
      from: i / HIP4_CALIBRATION_BUCKETS,
      to: (i + 1) / HIP4_CALIBRATION_BUCKETS,
      questions: group.questions,
      cameTrue: group.cameTrue,
      meanOdds: group.questions === 0 ? null : Math.round((group.odds / group.questions) * 1e6) / 1e6,
    })),
    closes: from === Infinity ? null : { from, to },
    left,
    pending: store.pending,
  };
}

const none = (reason: string): Hip4Calibration => ({ block: { status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null } });

/** The answer. `store` is null when the switch is off. */
export function buildCalibration(store: Hip4CalibrationStore | null, now: number): Hip4Calibration {
  if (!store) return none(HIP4_CALIBRATION_REASON.OFF);
  if (store.readAt === null || Object.keys(store.seen).length === 0) return none(store.stopped ? HIP4_CALIBRATION_REASON.UNREADABLE : HIP4_CALIBRATION_REASON.WAITING);
  const old = store.pending > 0 && now - store.readAt > HIP4_CALIBRATION_STALE_MS;
  const reasons = [...(store.stopped ? [HIP4_CALIBRATION_REASON.UNREADABLE] : old ? [HIP4_CALIBRATION_REASON.STALE] : []), ...(store.pending > 0 && !store.stopped ? [HIP4_CALIBRATION_REASON.FILLING] : [])];
  const status = old && !store.stopped ? 'stale' : reasons.length > 0 ? 'partial' : 'ok';
  return { block: { status, readAt: store.readAt, source: ['hypedexer', 'hyperliquid'], reasons, data: calibrationData(store) } };
}
