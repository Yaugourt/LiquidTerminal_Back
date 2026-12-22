import type { Hip4FillKind, Hip4FillLine } from '../../contracts/hip4/fills';
import type { NormalizedFill } from '../../types/fill-alerts.types';
import { decodeHip4Coin } from './hip4.registry';

/*
 * One line of HIP-4 fills, made from the live socket's fill or from a row of the provider's list. The outcome and the
 * side come from the coin's name, the kind from `dir`: the provider's `outcome_id`, `typeTrade`, `venue` and `deployer`
 * fields are never read. Pure: no I/O, no clock.
 */

/** `Buy` and `Sell` are trades; a merge (both sides given back at 0.5), a split and a negate are conversions, never a price. */
export function hip4KindOfDir(dir: string | undefined): Hip4FillKind {
  switch (dir) {
    case 'Buy':
    case 'Sell':
      return 'trade';
    case 'Split Outcome':
      return 'split';
    case 'Merge Outcome':
      return 'merge';
    case 'Negate Outcome':
      return 'negate';
    default:
      return 'other';
  }
}

/** What both sources give of a fill, before anything is checked. */
interface RawLine {
  time: number;
  coin: string;
  dir: string | undefined;
  px: number;
  sz: number;
  fee: number | undefined;
  feeToken: string | undefined;
  user: string;
  tid: number | undefined;
  crossed: boolean | undefined;
}

/** The line, or null when it is not a fill of an outcome's side or cannot be placed in time. */
function lineOf(raw: RawLine, origin: Hip4FillLine['origin']): Hip4FillLine | null {
  const coin = decodeHip4Coin(raw.coin);
  if (!coin || !Number.isFinite(raw.time) || !Number.isFinite(raw.px) || !(raw.px >= 0) || !Number.isFinite(raw.sz) || !(raw.sz >= 0) || raw.user === '') return null;
  const kind = hip4KindOfDir(raw.dir);
  return {
    time: raw.time,
    coin: raw.coin,
    outcomeId: coin.outcome,
    outcomeSide: coin.side,
    kind,
    dir: kind === 'trade' ? (raw.dir as 'Buy' | 'Sell') : null,
    px: raw.px,
    sz: raw.sz,
    notionalUsdc: raw.px * raw.sz,
    // A fee in another token is not USDC and is not added up with it.
    feeUsdc: raw.feeToken === 'USDC' && raw.fee !== undefined && Number.isFinite(raw.fee) ? raw.fee : null,
    user: raw.user.toLowerCase(),
    tid: raw.tid !== undefined && Number.isFinite(raw.tid) ? raw.tid : null,
    crossed: raw.crossed ?? null,
    origin,
  };
}

/** A fill of the live socket. */
export function hip4LineFromStream(fill: NormalizedFill): Hip4FillLine | null {
  return lineOf(
    {
      time: Number(fill.time),
      coin: fill.coin,
      dir: fill.dir,
      px: fill.px,
      sz: fill.sz,
      fee: fill.fee,
      feeToken: fill.feeToken,
      user: fill.wallet,
      tid: fill.tid,
      crossed: fill.crossed,
    },
    'stream'
  );
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const numeric = (value: unknown): number => (typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);

/** A row of `/hip4/fills` of the provider (`time_ms`, `user`, `coin`, `dir`, `px`, `sz`, `fee`, `tid`). */
export function hip4LineFromRest(row: unknown): Hip4FillLine | null {
  if (typeof row !== 'object' || row === null) return null;
  const { time_ms: time, coin, dir, px, sz, fee, feeToken, user, tid } = row as Record<string, unknown>;
  return lineOf(
    {
      time: numeric(time),
      coin: text(coin) ?? '',
      dir: text(dir),
      px: numeric(px),
      sz: numeric(sz),
      fee: numeric(fee),
      feeToken: text(feeToken),
      user: text(user) ?? '',
      tid: numeric(tid),
      crossed: undefined,
    },
    'rest'
  );
}

/** What tells two lines apart: a trade id has one line per side and per wallet. Without one, everything that says what happened. */
export function hip4LineKey(line: Hip4FillLine): string {
  const what = line.tid ?? `${line.time}:${line.px}:${line.sz}`;
  return `${what}:${line.coin}:${line.user}:${line.dir ?? line.kind}`;
}
