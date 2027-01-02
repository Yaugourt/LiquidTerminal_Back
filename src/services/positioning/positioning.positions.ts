import type { PositionCopy, PositionsCopy } from '../../contracts/traders/exposure';
import type { CohortPick } from './positioning.derive';

/*
 * The members' open positions as the positioning loop keeps them for the Traders Exposure page, derived without any I/O
 * from the states the tick already holds: exactly what Hyperliquid gives (coin, side, size, value, entry price,
 * leverage and its type, unrealized result, liquidation price, margin used), nothing computed. A figure Hyperliquid does
 * not give is null, a liquidation price above all (never 0).
 */

/** The fields of a position this derivation reads; the loop's state type carries fewer, so it is read through this. */
interface RawPosition {
  coin?: unknown;
  szi?: unknown;
  entryPx?: unknown;
  positionValue?: unknown;
  unrealizedPnl?: unknown;
  liquidationPx?: unknown;
  marginUsed?: unknown;
  leverage?: { type?: unknown; value?: unknown } | null;
}
export interface RawState {
  time?: unknown;
  assetPositions?: Array<{ position: RawPosition }>;
}

const num = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

/** One position, or null when it is not open (no size, no value) or has no leverage Hyperliquid names. */
export function positionCopy(raw: RawPosition): PositionCopy | null {
  const szi = num(raw.szi);
  const value = num(raw.positionValue);
  const leverage = num(raw.leverage?.value);
  const type = raw.leverage?.type;
  if (typeof raw.coin !== 'string' || szi === null || szi === 0 || value === null || Math.abs(value) <= 0) return null;
  if (leverage === null || (type !== 'cross' && type !== 'isolated')) return null;
  const liquidationPx = num(raw.liquidationPx);
  return {
    coin: raw.coin,
    side: szi > 0 ? 'long' : 'short',
    size: Math.abs(szi),
    value: Math.abs(value),
    entryPx: num(raw.entryPx),
    leverage: { type, value: leverage },
    unrealizedPnl: num(raw.unrealizedPnl),
    // A price of zero or below is not a price: it is absent.
    liquidationPx: liquidationPx !== null && liquidationPx > 0 ? liquidationPx : null,
    marginUsed: num(raw.marginUsed),
  };
}

/** The members whose state was read, with their open positions; a member's time is its state's `time` when it has one, else the tick's. */
export function positionsCopy(readAt: number, cohortSize: number, read: ReadonlyArray<{ pick: Pick<CohortPick, 'address'>; state: unknown }>): PositionsCopy {
  return {
    readAt,
    cohortSize,
    rows: read.map(({ pick, state }) => {
      const s = state as RawState;
      const time = num(s.time);
      const positions = (s.assetPositions ?? []).flatMap((entry) => {
        const position = positionCopy(entry.position);
        return position ? [position] : [];
      });
      return { address: pick.address, readAt: time !== null && time > 0 ? Math.round(time) : readAt, positions };
    }),
  };
}
