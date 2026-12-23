import type { CountedSymbol, SupplySymbol } from '../../constants/stable';
import type { Mints } from '../../contracts/stable/supply';
import type { Copy } from './stable.copies';
import type { FlowsCopy } from './stable.flows';
import type { SpotList } from './stable.list';
import type { Book, Candle } from './stable.peg';
import type { SpotSeries } from './stable.spot';
import type { SupplyCopy } from './stable.supply';
import type { InterestLedger, ReserveDay } from './stable.yield';

/** Declared maximum of each stablecoin (null when Hyperliquid refuses it), and when it was read. */
export type DetailsCopy = Record<string, { maxSupply: number | null; at: number }>;
export type CandlesCopy = { end: number; rows: Record<SupplySymbol, Candle[]> };
export interface Hip3Dex {
  dex: string;
  name: string | null;
  collateral: number | null;
  listed: number;
  live: number;
  halted: number;
  volumeUsd: number;
  openInterestUsd: number;
}
export interface HoldersList {
  holders: number;
  total: number;
  /** The first rows of the list, the accounts that are not holders included. */
  rows: { address: string; units: number }[];
}

/** What the blocks are made from: every input a copy, null when there is none (or when the page does not use it). */
export interface StableInputs {
  now: number;
  list: Copy<SpotList> | null;
  series: Copy<SpotSeries> | null;
  supply: Copy<SupplyCopy> | null;
  details: Copy<DetailsCopy> | null;
  books: Copy<Record<string, Book>> | null;
  hours: Copy<CandlesCopy> | null;
  days: Copy<CandlesCopy> | null;
  flows: Copy<FlowsCopy> | null;
  ledger: Copy<InterestLedger> | null;
  otherLedgers: Copy<Record<SupplySymbol, { transfers: number; payments: number }>> | null;
  mints: Copy<Mints> | null;
  hip3: Copy<Hip3Dex[]> | null;
  holders: Partial<Record<CountedSymbol, Copy<HoldersList>>> | null;
  reserveDays: Copy<ReserveDay[]> | null;
}
export type InputName = Exclude<keyof StableInputs, 'now'>;
export const noInputs = (now: number): StableInputs => ({
  now, list: null, series: null, supply: null, details: null, books: null, hours: null, days: null, flows: null, ledger: null,
  otherLedgers: null, mints: null, hip3: null, holders: null, reserveDays: null,
});
