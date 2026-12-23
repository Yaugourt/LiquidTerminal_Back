import type { Position } from '../../contracts/vaults/shared';
import { figure, shareOf, usd } from './vaults.numbers';

/* Perps accounts (`clearinghouseState`) and lending balances (`borrowLendUserState`). Pure. */

export interface PerpAccount {
  address: string;
  value: number;
  notional: number;
  marginUsed: number;
  positions: Position[];
}

interface RawPosition {
  coin: string;
  szi: string;
  positionValue: string;
  entryPx: string | null;
  unrealizedPnl: string;
  leverage: { type: string; value: number };
  liquidationPx: string | null;
  marginUsed: string;
}

export function readPerpAccount(raw: unknown, address: string): PerpAccount {
  const state = raw as { marginSummary?: Record<string, string>; assetPositions?: { position: RawPosition }[] } | null;
  if (!state?.marginSummary || !Array.isArray(state.assetPositions)) throw new Error('Unexpected clearinghouseState payload');
  const value = figure(state.marginSummary.accountValue, 'accountValue');
  const positions = state.assetPositions.map(({ position }): Position => {
    const size = figure(position.szi, 'szi');
    const notional = Math.abs(figure(position.positionValue, 'positionValue'));
    return {
      account: address,
      market: position.coin,
      side: size < 0 ? 'short' : 'long',
      size: Math.abs(size),
      valueUsd: usd(notional),
      shareOfAccount: shareOf(notional, value),
      entryPrice: position.entryPx === null ? null : figure(position.entryPx, 'entryPx'),
      unrealizedUsd: usd(figure(position.unrealizedPnl, 'unrealizedPnl')),
      leverage: figure(position.leverage.value, 'leverage'),
      marginMode: position.leverage.type === 'isolated' ? 'isolated' : 'cross',
      marginUsedUsd: usd(figure(position.marginUsed, 'marginUsed')),
      liquidationPrice: position.liquidationPx === null ? null : figure(position.liquidationPx, 'liquidationPx'),
    };
  });
  return { address, value: usd(value), notional: usd(figure(state.marginSummary.totalNtlPos, 'totalNtlPos')), marginUsed: usd(figure(state.marginSummary.totalMarginUsed, 'totalMarginUsed')), positions: positions.sort((a, b) => b.valueUsd - a.valueUsd) };
}

const USDC_INDEX = 0;
/** The USDC an address lends in Earn; 0 when it lends none. */
export function readLentUsdc(raw: unknown): number {
  const rows = (raw as { tokenToState?: [number, { supply?: { value?: string } }][] } | null)?.tokenToState;
  if (!Array.isArray(rows)) throw new Error('Unexpected borrowLendUserState payload');
  const usdc = rows.find(([token]) => token === USDC_INDEX)?.[1];
  return usdc ? usd(figure(usdc.supply?.value, 'supply')) : 0;
}
