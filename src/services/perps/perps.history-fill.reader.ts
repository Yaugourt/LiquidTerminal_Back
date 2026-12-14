import { HISTORY_FILL_READ_MEMO_MS, historyFillDays, historyFillEnabled, historyFillStatusKey } from '../../constants/perps.history-fill';
import { historyFillSchema, type HistoryFill, type HistoryFillKind } from '../../contracts/perps/history-fill';
import { CopyReader } from './perps.copy-reader';
import { historyFillOff, historyFillWaiting } from './perps.history-fill';

/**
 * What the pages say about each fill (`historyFill` of the answers), from the copy the job keeps: read at most every
 * few seconds per process, never an upstream call and never a query. A fill that is switched off says `off`; one that
 * is on and has no copy (not started, or its writer died and the copy expired) says `waiting`.
 */
export class HistoryFillReader {
  private static instance: HistoryFillReader;

  private readonly copies: Record<HistoryFillKind, CopyReader<HistoryFill>>;

  constructor(copies?: Record<HistoryFillKind, CopyReader<HistoryFill>>) {
    this.copies = copies ?? {
      funding: new CopyReader(historyFillStatusKey('funding'), historyFillSchema, HISTORY_FILL_READ_MEMO_MS),
      oi: new CopyReader(historyFillStatusKey('oi'), historyFillSchema, HISTORY_FILL_READ_MEMO_MS),
    };
  }

  public static getInstance(): HistoryFillReader {
    if (!HistoryFillReader.instance) HistoryFillReader.instance = new HistoryFillReader();
    return HistoryFillReader.instance;
  }

  public async get(kind: HistoryFillKind): Promise<HistoryFill> {
    const depthDays = historyFillDays(kind);
    if (!historyFillEnabled(kind)) return historyFillOff(kind, depthDays);
    const copy = await this.copies[kind].get();
    return copy && copy.kind === kind ? copy : historyFillWaiting(kind, depthDays);
  }
}

/**
 * The part of an answer's key (its ETag) that moves when the status of its fill does, so a held answer is rebuilt then and
 * not otherwise. Empty for a fill that is off: those answers keep the key they had before the status existed.
 * A finished fill is named by its state alone (its counts no longer move), a fill at work by its counts too.
 */
export const historyFillKey = (fill: HistoryFill): string => {
  if (fill.state === 'off') return '';
  return fill.state === 'done' ? '-fill-done' : `-fill-${fill.state}-${fill.marketsDone}.${fill.marketsTotal}.${fill.marketsFailed}`;
};
