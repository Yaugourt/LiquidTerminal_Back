import {
  LINKED_CONTRACT,
  PROOF_TOLERANCE_UNITS,
  RESERVE_TRAIL_KEEP,
  RESERVE_TRAIL_STEP_MS,
  STABLECOINS,
  SUPPLY_SYMBOLS,
  SUPPLY_TOKENS,
  TREASURY,
  USDC_CONTRACT,
  USDC_DECIMALS,
  type SupplySymbol,
} from '../../constants/stable';
import { balanceOf, totalSupply, type ContractCall, type EvmBlock } from '../../clients/hyperevm/hyperevm.client';
import { systemAddressOf } from '../spot/bridgeReserve.service';
import { figure, sumOf } from './stable.numbers';

/* The reserve of USDC and the real supply of the other counted stablecoins. Pure. */

/** What HyperCore says of one stablecoin. */
export interface CoreBalances {
  system: number;
  parked: number;
}
/** What HyperEVM says, all of one block. */
export interface EvmSupplies {
  block: EvmBlock;
  treasury: number;
  linkedContract: number;
  usdcSupply: number;
  tokens: Record<SupplySymbol, { atSystemAddress: number; supply: number }>;
}
export interface SupplyCopy {
  core: Record<SupplySymbol, CoreBalances>;
  evm: EvmSupplies;
  /** `[read at, reserve]`, 5 minutes apart at least: to find the reserve of the moment the spot balances were read. */
  trail: [number, number][];
}

export const indexOf = (symbol: string): number => STABLECOINS.find((known) => known.symbol === symbol)!.index;
export const systemOf = (symbol: string): string => systemAddressOf(indexOf(symbol));

/** One token's balance in a `spotClearinghouseState` answer; an account without it holds 0. */
export function spotBalance(raw: unknown, token: number): number {
  const { balances } = (raw ?? {}) as { balances?: { token: number; total: string }[] };
  if (!Array.isArray(balances)) throw new Error('Unexpected spotClearinghouseState payload');
  const held = balances.find((row) => row.token === token);
  return held ? figure(held.total, 'spot balance') : 0;
}

/** The reserve alone: what the daily record reads. */
export const RESERVE_CALLS: readonly ContractCall[] = [balanceOf(USDC_CONTRACT, TREASURY), balanceOf(USDC_CONTRACT, LINKED_CONTRACT), totalSupply(USDC_CONTRACT)];
export const SUPPLY_CALLS: readonly ContractCall[] = [
  ...RESERVE_CALLS,
  ...SUPPLY_SYMBOLS.flatMap((symbol) => [balanceOf(SUPPLY_TOKENS[symbol].contract, systemOf(symbol)), totalSupply(SUPPLY_TOKENS[symbol].contract)]),
];
/** Units of a token, precise to its sixth decimal. */
export const units = (value: bigint, decimals: number): number => Number(value / 10n ** BigInt(decimals - 6)) / 1e6;

export function readEvmSupplies({ block, values }: { block: EvmBlock; values: bigint[] }): EvmSupplies {
  const [treasury, linkedContract, usdcSupply] = values.slice(0, 3).map((value) => units(value, USDC_DECIMALS));
  const tokens = Object.fromEntries(
    SUPPLY_SYMBOLS.map((symbol, i) => {
      const { decimals } = SUPPLY_TOKENS[symbol];
      return [symbol, { atSystemAddress: units(values[3 + i * 2], decimals), supply: units(values[4 + i * 2], decimals) }];
    })
  ) as EvmSupplies['tokens'];
  if (!(treasury + linkedContract > 0)) throw new Error('The USDC reserve reads zero');
  return { block, treasury, linkedContract, usdcSupply, tokens };
}

export const reserveOf = (evm: Pick<EvmSupplies, 'treasury' | 'linkedContract'>): number => evm.treasury + evm.linkedContract;

export function addToTrail(trail: SupplyCopy['trail'], at: number, reserve: number): SupplyCopy['trail'] {
  const last = trail[trail.length - 1];
  return last && at - last[0] < RESERVE_TRAIL_STEP_MS ? trail : [...trail, [at, reserve] as [number, number]].slice(-RESERVE_TRAIL_KEEP);
}

export interface RealSupply {
  units: number;
  /** The other reading of the same supply: the ERC-20 balance of the system address. */
  onHyperEvm: number;
  differenceUnits: number;
  matches: boolean;
}
/** Maximum supply less what never circulated (system address, genesis holders). The amounts taken off are placeholders: never shown. */
export function realSupply(copy: SupplyCopy, symbol: SupplySymbol, maxSupply: number): RealSupply | null {
  const { system, parked } = copy.core[symbol];
  const real = maxSupply - system - parked;
  if (!(real >= 0)) return null;
  const onHyperEvm = copy.evm.tokens[symbol].atSystemAddress;
  const differenceUnits = Math.abs(real - onHyperEvm);
  return { units: real, onHyperEvm, differenceUnits, matches: differenceUnits <= PROOF_TOLERANCE_UNITS };
}

export interface CountedTerm {
  symbol: string;
  basis: 'reserve' | 'realSupply';
  usd: number;
}
/** One unit is one dollar. Null when the supply of one of them cannot be given: a total never lacks a term silently. */
export function countedTerms(copy: SupplyCopy, maxSupplies: ReadonlyMap<string, number>): CountedTerm[] | null {
  const terms: CountedTerm[] = [{ symbol: 'USDC', basis: 'reserve', usd: reserveOf(copy.evm) }];
  for (const symbol of SUPPLY_SYMBOLS) {
    const max = maxSupplies.get(symbol);
    const real = max === undefined ? null : realSupply(copy, symbol, max);
    if (!real) return null;
    terms.push({ symbol, basis: 'realSupply', usd: real.units });
  }
  return terms;
}
export const totalOf = (terms: readonly CountedTerm[]): number => sumOf(terms, (term) => term.usd);
