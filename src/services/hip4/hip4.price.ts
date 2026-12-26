import type { Hip4OverviewMarket } from '../../contracts/hip4/overview';
import type { Hip4Price, Hip4PricedMarket } from '../../contracts/hip4/price';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { required } from '../perps/perps.overview';
import type { Hip4OutcomeInfo } from './hip4.digest';

/*
 * The price of a market: the last trade of its lead outcome. Shared by the routes that show a price, so that two pages
 * never show two prices of one market. Pure: no I/O, no clock.
 */

/** The last trade of one side coin. */
export interface Hip4LastTrade {
  px: number;
  sz: number;
  time: number;
  side: 'A' | 'B';
}

/** The last trades the live fills keep. */
export interface Hip4LastTrades {
  /** False when the live fills are off or not started: nothing can be said of a price. */
  isOn(): boolean;
  lastTrade(coin: string): Hip4LastTrade | null;
}

/** The outcome a market is priced by, and its name within a question (null when the outcome is the market). */
export interface Hip4LeadOutcome {
  outcomeId: number;
  name: string | null;
}

/**
 * The lead outcome of every market, by `kind:id`: the named outcome with the most contracts, ties to the lowest number.
 * The residual outcome of a question ("Other") leads only when the question holds nothing else.
 */
export function hip4LeadOutcomes(outcomes: ReadonlyMap<number, Hip4OutcomeInfo>): Map<string, Hip4LeadOutcome> {
  const best = new Map<string, { outcomeId: number; info: Hip4OutcomeInfo }>();
  for (const [outcomeId, info] of outcomes) {
    const key = `${info.kind}:${info.marketId}`;
    const held = best.get(key);
    const rank = held
      ? Number(held.info.fallback) - Number(info.fallback) || (info.contracts24h ?? -1) - (held.info.contracts24h ?? -1) || held.outcomeId - outcomeId
      : 1;
    if (rank > 0) best.set(key, { outcomeId, info });
  }
  return new Map([...best].map(([key, { outcomeId, info }]) => [key, { outcomeId, name: info.name }]));
}

/**
 * The implied probability of an outcome from its last trade: the more recent of the two sides', the No side's being
 * turned into `1 - price` (the two books mirror each other). Eight decimals, so that `1 - 0.9` reads 0.1.
 */
export function hip4Price(lead: Hip4LeadOutcome, trades: Hip4LastTrades): Hip4Price {
  const base = { outcomeId: lead.outcomeId, outcomeName: lead.name };
  const none = { ...base, value: null, kind: null, at: null, complement: false };
  if (!trades.isOn()) return { ...none, reason: HIP4_REASON.FILLS_FEED_OFF };
  const yes = trades.lastTrade(`#${lead.outcomeId * 10}`);
  const no = trades.lastTrade(`#${lead.outcomeId * 10 + 1}`);
  const complement = no !== null && (yes === null || no.time > yes.time);
  const trade = complement ? no : yes;
  if (!trade) return { ...none, reason: HIP4_REASON.NO_TRADE_SEEN };
  const value = complement ? Math.round((1 - trade.px) * 1e8) / 1e8 : trade.px;
  return { ...base, value, kind: 'last', at: trade.time, complement, reason: null };
}

/** Each row of a list with the price of its lead outcome. `outcomes` is the digest's: every market row has one there. */
export function withPrices(rows: readonly Hip4OverviewMarket[], outcomes: ReadonlyMap<number, Hip4OutcomeInfo>, trades: Hip4LastTrades): Hip4PricedMarket[] {
  const leads = hip4LeadOutcomes(outcomes);
  return rows.map((row) => ({ ...row, price: hip4Price(required(leads.get(`${row.kind}:${row.id}`) ?? null), trades) }));
}
