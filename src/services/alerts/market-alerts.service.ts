import { prisma } from '../../core/prisma.service';
import { prismaTelegram } from '../../core/prisma.telegram.service';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { InternalWebSocketServer } from '../../websocket/ws.server';
import { readPerpContextsCopy } from '../../clients/hyperliquid/perp/perp.copy';
import { Hip3UniverseService } from '../hip3/hip3-universe.service';
import { SPOT_MARKET_STALE_AFTER_MS, SPOT_PERPS_STALE_AFTER_MS, SPOT_RAW_AT_KEY, SPOT_RAW_KEY } from '../../constants/spot';
import { AssetContext, SpotContext } from '../../types/market.types';
import { FundingSign, FundingSignTracker, FLIP_HOLD_MS, hip3Rows, spotRows, SpotRow } from './market-alerts.sources';
import { LiquidationsWebSocketService } from '../liquidations/liquidations.ws.service';
import { AggregatedLiquidation } from '../../types/liquidations.types';
import { escapeHtml } from '../../utils/telegram.formatting';
import { renderAlertMessage, SITE } from '../../utils/alert-message';
import { isDatedInFuture } from '../../utils/liquidation-time';
import { AlertEngine, AlertRule } from './alert-engine';
import { AlertRuleParams, AlertRuleType } from './alert-rule.types';
import {
  LedgerUpdate,
  RY_ASSISTANCE_FUND,
  RY_INTEREST_ADDRESS,
  RY_MIN_USDC,
} from '../revenue/reserve-yield.ledger';
import { readReserveLedger } from '../revenue/reserve-yield.source';

/**
 * Market alerts: price (perps, HIP-3 and spot), funding and its sign, open
 * interest, listings, leverage changes and liquidation cascades, from rules in the generic AlertRule table.
 *
 * Sources already running in the backend: the copies the perp, spot and HIP-3
 * pollers keep (read only, no upstream call of ours) and the processed
 * liquidation stream. The trackers below
 * turn them into events; the shared AlertEngine matches, dedups, budgets and
 * delivers them on the generic `alert` channel.
 */

// ============================================================================
// EVENTS
// ============================================================================

export type MarketEvent =
  | {
      kind: 'tick';
      id: string;
      coin: string;
      ts: number;
      px: number;
      prevPx: number | null;
      change1hPct: number | null;
      change24hPct: number | null;
      fundingAprPct: number;
      oiUsd: number;
      oiChange1hPct: number | null;
    }
  | {
      /** A spot token: its own kind, so a perp rule on the same name never sees it. */
      kind: 'spot_tick';
      id: string;
      coin: string;
      shown: string;
      ts: number;
      px: number;
      prevPx: number | null;
      change1hPct: number | null;
      change24hPct: number | null;
    }
  | { kind: 'hip3_listing'; id: string; coin: string; ts: number; maxLeverage: number; px: number }
  | { kind: 'funding_flip'; id: string; coin: string; ts: number; sign: FundingSign; fundingAprPct: number; px: number }
  | { kind: 'listing'; id: string; coin: string; ts: number; maxLeverage: number; px: number }
  | { kind: 'leverage'; id: string; coin: string; ts: number; from: number; to: number }
  | { kind: 'cascade'; id: string; coin: string; ts: number; usd60s: number; count60s: number; scope: 'coin' | 'market' }
  | {
      kind: 'reserve_yield';
      id: string;
      coin: string;
      ts: number;
      /** `paid`: reached the interest address; `to_fund`: sent on to the Assistance Fund. */
      stage: 'paid' | 'to_fund';
      amount: number;
      from: string;
      hash: string;
    };

/** Market-wide events carry this coin; coin-specific rules never match it. */
export const MARKET_WIDE = '*';

const HOUR = 3_600_000;

export interface PerpRow {
  name: string;
  maxLeverage: number;
  isDelisted?: boolean;
  markPx: number;
  prevDayPx: number;
  funding: number;
  openInterest: number;
}

/**
 * Turns successive perp snapshots into events. Keeps one hour of (ts, px,
 * oiUsd) samples per coin for the 1h changes; 24h change uses prevDayPx.
 * Listing detection compares coin sets; the first snapshot only seeds them.
 */
export class MarketSnapshotTracker {
  private readonly history = new Map<string, { ts: number; px: number; oiUsd: number }[]>();
  private readonly lastPx = new Map<string, number>();
  private readonly lastLeverage = new Map<string, number>();
  private knownCoins: Set<string> | null = null;

  constructor(knownCoins?: Iterable<string>) {
    if (knownCoins) this.knownCoins = new Set(knownCoins);
  }

  get coins(): string[] {
    return [...(this.knownCoins ?? [])];
  }

  update(rows: PerpRow[], ts: number): MarketEvent[] {
    const events: MarketEvent[] = [];
    const seeding = this.knownCoins === null;
    const known = this.knownCoins ?? new Set<string>();

    for (const r of rows) {
      if (r.isDelisted || !(r.markPx > 0)) continue;
      const coin = r.name;
      const oiUsd = r.openInterest * r.markPx;

      if (!seeding && !known.has(coin)) {
        events.push({ kind: 'listing', id: `listing:${coin}`, coin, ts, maxLeverage: r.maxLeverage, px: r.markPx });
      }
      known.add(coin);

      const prevLev = this.lastLeverage.get(coin);
      if (prevLev !== undefined && prevLev !== r.maxLeverage) {
        events.push({ kind: 'leverage', id: `leverage:${coin}:${ts}`, coin, ts, from: prevLev, to: r.maxLeverage });
      }
      this.lastLeverage.set(coin, r.maxLeverage);

      const samples = this.history.get(coin) ?? [];
      samples.push({ ts, px: r.markPx, oiUsd });
      while (samples.length && samples[0].ts < ts - HOUR) samples.shift();
      this.history.set(coin, samples);
      // A 1h change needs close to an hour of history (restarts begin empty).
      const base = samples[0];
      const hasHour = base && ts - base.ts >= 55 * 60_000;

      events.push({
        kind: 'tick',
        id: `tick:${coin}:${ts}`,
        coin,
        ts,
        px: r.markPx,
        prevPx: this.lastPx.get(coin) ?? null,
        change1hPct: hasHour ? ((r.markPx - base.px) / base.px) * 100 : null,
        change24hPct: r.prevDayPx > 0 ? ((r.markPx - r.prevDayPx) / r.prevDayPx) * 100 : null,
        fundingAprPct: r.funding * 24 * 365 * 100,
        oiUsd,
        oiChange1hPct: hasHour && base.oiUsd > 0 ? ((oiUsd - base.oiUsd) / base.oiUsd) * 100 : null,
      });
      this.lastPx.set(coin, r.markPx);
    }
    this.knownCoins = known;
    return events;
  }
}

/**
 * Rolling 60s liquidation totals per coin and market-wide. A liquidation dated in the future
 * is left out: one bad row would otherwise count as a cascade of its whole notional.
 */
export class CascadeTracker {
  private readonly windows = new Map<string, { ts: number; usd: number }[]>();

  constructor(private readonly windowMs = 60_000) {}

  add(liq: AggregatedLiquidation, now: number): MarketEvent[] {
    if (isDatedInFuture(liq.time_ms, now)) return [];
    const out: MarketEvent[] = [];
    for (const [coin, scope] of [
      [liq.coin, 'coin'],
      [MARKET_WIDE, 'market'],
    ] as const) {
      // Grouped without case, but shown and linked as Hyperliquid spells it (kPEPE, xyz:TSLA).
      const key = coin.toUpperCase();
      const w = this.windows.get(key) ?? [];
      w.push({ ts: now, usd: liq.notional_total });
      while (w.length && w[0].ts < now - this.windowMs) w.shift();
      this.windows.set(key, w);
      out.push({
        kind: 'cascade',
        id: `cascade:${key}:${liq.hash}`,
        coin,
        ts: now,
        usd60s: w.reduce((s, x) => s + x.usd, 0),
        count60s: w.length,
        scope,
      });
    }
    return out;
  }
}

/** Ticks of the spot tokens, from the same history and 1h / 24h changes as the perps. */
export class SpotTracker {
  private readonly tracker = new MarketSnapshotTracker();

  update(rows: SpotRow[], ts: number): MarketEvent[] {
    const shown = new Map(rows.map((r) => [r.name, r.shown]));
    const asPerp = rows.map((r) => ({ name: r.name, markPx: r.markPx, prevDayPx: r.prevDayPx, maxLeverage: 0, funding: 0, openInterest: 0 }));
    return this.tracker.update(asPerp, ts).flatMap((e): MarketEvent[] => {
      if (e.kind !== 'tick') return [];
      const { coin, px, prevPx, change1hPct, change24hPct } = e;
      return [{ kind: 'spot_tick', id: `spot:${coin}:${ts}`, coin, shown: shown.get(coin) ?? coin, ts, px, prevPx, change1hPct, change24hPct }];
    });
  }
}

// ============================================================================
// RESERVE YIELD
// ============================================================================

export { RY_INTEREST_ADDRESS, RY_ASSISTANCE_FUND, RY_MIN_USDC };
export type { LedgerUpdate };

/**
 * Reads the interest address ledger into reserve yield events: USDC arriving
 * from outside is a payment, USDC leaving for the Assistance Fund is the
 * forward. System sends carry a zero hash, so ids include the time.
 */
export function reserveYieldEvents(updates: LedgerUpdate[], after: number): MarketEvent[] {
  const out: MarketEvent[] = [];
  for (const u of updates) {
    if (u.time <= after || u.delta.type !== 'send' || u.delta.token !== 'USDC') continue;
    const from = (u.delta.user ?? '').toLowerCase();
    const to = (u.delta.destination ?? '').toLowerCase();
    const amount = Number(u.delta.amount ?? 0);
    if (!(amount >= RY_MIN_USDC)) continue;
    let stage: 'paid' | 'to_fund' | null = null;
    if (to === RY_INTEREST_ADDRESS && from !== RY_INTEREST_ADDRESS) stage = 'paid';
    else if (from === RY_INTEREST_ADDRESS && to === RY_ASSISTANCE_FUND) stage = 'to_fund';
    if (!stage) continue;
    out.push({ kind: 'reserve_yield', id: `ry:${stage}:${u.hash}:${u.time}`, coin: 'USDC', ts: u.time, stage, amount, from, hash: u.hash });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

// ============================================================================
// RULES
// ============================================================================

export interface MarketRuleRow {
  id: string;
  telegramId: string;
  type: AlertRuleType;
  name: string;
  params: AlertRuleParams[AlertRuleType];
}

export interface MarketRule extends AlertRule<MarketEvent> {
  type: AlertRuleType;
  name: string;
  params: Record<string, unknown>;
}

/** Minimum time between two alerts of one rule on one coin. */
const RULE_COOLDOWN_MS: Partial<Record<AlertRuleType, number>> = {
  price_cross: 15 * 60_000,
  funding: 8 * HOUR,
  oi_surge: HOUR,
  liq_cascade: 10 * 60_000,
  spot_price_cross: 15 * 60_000,
  funding_flip: 4 * HOUR,
};

/** HIP-3 markets are named `dex:ASSET`; no native perp is. */
const isHip3 = (coin: string) => coin.includes(':');

/**
 * Compile stored rules into engine rules. `cooldowns` outlives each compile
 * (rules are recompiled every 30s) so a rule doesn't re-fire after a refresh.
 */
export function compileMarketRules(rows: MarketRuleRow[], cooldowns: Map<string, number>): MarketRule[] {
  const cooled = (rule: MarketRuleRow, coin: string, ts: number, ms: number) => {
    const key = `${rule.id}:${coin}`;
    const last = cooldowns.get(key);
    if (last !== undefined && ts - last < ms) return false;
    cooldowns.set(key, ts);
    return true;
  };

  return rows.map((row) => {
    const p = row.params as Record<string, unknown>;
    const coin = (p.coin as string | null | undefined) ?? null;
    const base = { id: row.id, telegramId: row.telegramId, dedupScope: row.id, type: row.type, name: row.name, params: p, wallets: [] };
    const coins = coin ? [coin] : [];
    let test: (e: MarketEvent) => boolean;

    // "Any coin" means any native perp: a HIP-3 market only fires the rules that name it.
    const covers = (c: string) => coin !== null || !isHip3(c);

    switch (row.type) {
      case 'price_cross':
      case 'spot_price_cross': {
        const kind = row.type === 'price_cross' ? 'tick' : 'spot_tick';
        const level = p.level as number;
        const above = p.direction === 'above';
        test = (e) =>
          (e.kind === 'tick' || e.kind === 'spot_tick') &&
          e.kind === kind &&
          e.prevPx !== null &&
          (above ? e.prevPx < level && e.px >= level : e.prevPx > level && e.px <= level) &&
          cooled(row, e.coin, e.ts, RULE_COOLDOWN_MS[row.type] as number);
        break;
      }
      case 'price_move':
      case 'spot_price_move': {
        const kind = row.type === 'price_move' ? 'tick' : 'spot_tick';
        const threshold = p.pct as number;
        const window = p.window as '1h' | '24h';
        const dir = p.direction as 'up' | 'down' | 'both';
        test = (e) => {
          if ((e.kind !== 'tick' && e.kind !== 'spot_tick') || e.kind !== kind || !covers(e.coin)) return false;
          const ch = window === '1h' ? e.change1hPct : e.change24hPct;
          if (ch === null) return false;
          const hit = dir === 'up' ? ch >= threshold : dir === 'down' ? ch <= -threshold : Math.abs(ch) >= threshold;
          return hit && cooled(row, e.coin, e.ts, window === '1h' ? HOUR : 24 * HOUR);
        };
        break;
      }
      case 'funding': {
        const apr = p.aprPct as number;
        test = (e) => e.kind === 'tick' && covers(e.coin) && Math.abs(e.fundingAprPct) >= apr && cooled(row, e.coin, e.ts, RULE_COOLDOWN_MS.funding as number);
        break;
      }
      case 'oi_surge': {
        const threshold = p.pct as number;
        const minOi = p.minOiUsd as number;
        test = (e) =>
          e.kind === 'tick' &&
          covers(e.coin) &&
          e.oiChange1hPct !== null &&
          e.oiChange1hPct >= threshold &&
          e.oiUsd >= minOi &&
          cooled(row, e.coin, e.ts, RULE_COOLDOWN_MS.oi_surge as number);
        break;
      }
      case 'listing':
        test = (e) => e.kind === 'listing';
        break;
      case 'hip3_listing':
        test = (e) => e.kind === 'hip3_listing';
        break;
      case 'funding_flip':
        test = (e) => e.kind === 'funding_flip' && cooled(row, e.coin, e.ts, RULE_COOLDOWN_MS.funding_flip as number);
        break;
      case 'leverage':
        test = (e) => e.kind === 'leverage';
        break;
      case 'liq_cascade': {
        const min = p.minUsd as number;
        // No coin = market-wide totals only; a coin = that coin's totals only.
        const scope = coin ? 'coin' : 'market';
        test = (e) =>
          e.kind === 'cascade' &&
          e.scope === scope &&
          e.usd60s >= min &&
          cooled(row, e.coin, e.ts, RULE_COOLDOWN_MS.liq_cascade as number);
        break;
      }
      case 'reserve_yield':
        test = (e) => e.kind === 'reserve_yield';
        break;
      default:
        test = () => false;
    }
    // Market-wide cascade rules must still reach the '*' events through the index.
    const indexCoins = row.type === 'liq_cascade' && !coin ? [MARKET_WIDE] : coins;
    return { ...base, coins: indexCoins, matches: test };
  });
}

// ============================================================================
// MESSAGES
// ============================================================================

const money = (v: number) =>
  Math.abs(v) >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : Math.abs(v) >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : Math.abs(v) >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(2)}`;
const price = (v: number) => `$${v.toLocaleString('en-US', { maximumSignificantDigits: 6 })}`;
const signed = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
const coinName = (coin: string) => (coin === MARKET_WIDE ? 'All markets' : escapeHtml(coin));
const marketLink = (coin: string) => {
  if (coin === MARKET_WIDE) return { label: 'Perp markets', url: `${SITE}/market/perp` };
  const label = `${coin} market`;
  if (!isHip3(coin)) return { label, url: `${SITE}/market/perp/${encodeURIComponent(coin)}` };
  const [dex, asset] = coin.split(':');
  return { label, url: `${SITE}/market/perpdex/${encodeURIComponent(dex)}/${encodeURIComponent(asset)}` };
};
const spotLink = (coin: string, shown: string) => ({ label: `${coin} spot market`, url: `${SITE}/market/spot/${encodeURIComponent(shown)}` });
const paying = (positive: boolean) => (positive ? '🟢 Longs pay shorts' : '🔴 Shorts pay longs');

/** Market alerts share the alert message shape of fills and liquidations (utils/alert-message). */
export function formatMarketAlert(rule: MarketRule, e: MarketEvent): string {
  switch (e.kind) {
    case 'tick': {
      const ch24 = e.change24hPct !== null ? `${signed(e.change24hPct)} in 24h` : null;
      if (rule.type === 'price_cross') {
        const up = rule.params.direction === 'above';
        return renderAlertMessage({
          icon: '🎯',
          headline: `${coinName(e.coin)} ${up ? 'above' : 'below'} ${price(rule.params.level as number)}`,
          alertName: rule.name,
          lines: [`💵 Now ${price(e.px)}${ch24 ? ` · ${ch24}` : ''}`],
          links: [marketLink(e.coin)],
        });
      }
      if (rule.type === 'funding') {
        return renderAlertMessage({
          icon: '💸',
          headline: `${coinName(e.coin)} funding ${e.fundingAprPct.toFixed(1)}% a year`,
          alertName: rule.name,
          lines: [
            paying(e.fundingAprPct >= 0),
            `💵 ${price(e.px)}${Number.isFinite(e.oiUsd) ? ` · open interest ${money(e.oiUsd)}` : ''}`,
          ],
          links: [marketLink(e.coin)],
        });
      }
      if (rule.type === 'oi_surge') {
        return renderAlertMessage({
          icon: '📊',
          headline: `${coinName(e.coin)} open interest ${signed(e.oiChange1hPct ?? 0)} in 1h`,
          alertName: rule.name,
          lines: [`📊 Now ${money(e.oiUsd)}`, `💵 ${price(e.px)}${ch24 ? ` · ${ch24}` : ''}`],
          links: [marketLink(e.coin)],
        });
      }
      const window = rule.params.window === '1h' ? '1h' : '24h';
      const ch = window === '1h' ? e.change1hPct : e.change24hPct;
      return renderAlertMessage({
        icon: (ch ?? 0) >= 0 ? '📈' : '📉',
        headline: `${coinName(e.coin)} ${signed(ch ?? 0)} in ${window}`,
        alertName: rule.name,
        lines: [
          `💵 Now ${price(e.px)}`,
          window === '1h' && e.change24hPct !== null ? `📅 ${signed(e.change24hPct)} in 24h` : null,
        ],
        links: [marketLink(e.coin)],
      });
    }
    case 'spot_tick': {
      const link = spotLink(e.coin, e.shown);
      if (rule.type === 'spot_price_cross') {
        const up = rule.params.direction === 'above';
        return renderAlertMessage({
          icon: '🎯',
          headline: `${coinName(e.coin)} spot ${up ? 'above' : 'below'} ${price(rule.params.level as number)}`,
          alertName: rule.name,
          lines: [`💵 Now ${price(e.px)}${e.change24hPct !== null ? ` · ${signed(e.change24hPct)} in 24h` : ''}`],
          links: [link],
        });
      }
      const window = rule.params.window === '1h' ? '1h' : '24h';
      const ch = window === '1h' ? e.change1hPct : e.change24hPct;
      return renderAlertMessage({
        icon: (ch ?? 0) >= 0 ? '📈' : '📉',
        headline: `${coinName(e.coin)} spot ${signed(ch ?? 0)} in ${window}`,
        alertName: rule.name,
        lines: [
          `💵 Now ${price(e.px)}`,
          window === '1h' && e.change24hPct !== null ? `📅 ${signed(e.change24hPct)} in 24h` : null,
        ],
        links: [link],
      });
    }
    case 'hip3_listing':
      return renderAlertMessage({
        icon: '🆕',
        headline: `${coinName(e.coin)} HIP-3 market is live`,
        alertName: rule.name,
        lines: [e.maxLeverage > 0 ? `⚙️ Up to ${e.maxLeverage}x leverage` : null, `💵 Mark ${price(e.px)}`],
        links: [marketLink(e.coin)],
      });
    case 'funding_flip':
      return renderAlertMessage({
        icon: '🔄',
        headline: `${coinName(e.coin)} funding turned ${e.sign > 0 ? 'positive' : 'negative'}`,
        alertName: rule.name,
        lines: [
          paying(e.sign > 0),
          `💸 ${e.fundingAprPct.toFixed(1)}% a year · held ${FLIP_HOLD_MS / 60_000} min`,
          `💵 ${price(e.px)}`,
        ],
        links: [marketLink(e.coin)],
      });
    case 'listing':
      return renderAlertMessage({
        icon: '🆕',
        headline: `${coinName(e.coin)} perp is live`,
        alertName: rule.name,
        lines: [`⚙️ Up to ${e.maxLeverage}x leverage`, `💵 Mark ${price(e.px)}`],
        links: [marketLink(e.coin)],
      });
    case 'leverage':
      return renderAlertMessage({
        icon: '⚙️',
        headline: `${coinName(e.coin)} max leverage ${e.from}x → ${e.to}x`,
        alertName: rule.name,
        lines: [e.to < e.from ? '🔻 Leverage cut: positions above the new cap may need more margin' : '🔺 Leverage raised'],
        links: [marketLink(e.coin)],
      });
    case 'cascade':
      return renderAlertMessage({
        icon: '🚨',
        headline: `${coinName(e.coin)}: ${money(e.usd60s)} liquidated in 60s`,
        alertName: rule.name,
        lines: [`🧩 ${e.count60s} liquidation${e.count60s > 1 ? 's' : ''} in the last minute`],
        links: [{ label: 'Liquidations feed', url: `${SITE}/explorer/liquidations` }, marketLink(e.coin)],
      });
    case 'reserve_yield': {
      const amount = `${e.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;
      const tx = /^0x0+$/.test(e.hash) ? [] : [{ label: 'Transaction', url: `${SITE}/explorer/transaction/${e.hash}` }];
      return renderAlertMessage({
        icon: e.stage === 'paid' ? '💵' : '🔥',
        headline: e.stage === 'paid' ? `Reserve yield paid to Hyperliquid · ${money(e.amount)}` : `Reserve yield sent to the Assistance Fund · ${money(e.amount)}`,
        alertName: rule.name,
        lines:
          e.stage === 'paid'
            ? [`💵 ${amount} reached the protocol's interest address`, '➡️ Next: it goes to the Assistance Fund, which buys HYPE with it']
            : [`🔥 ${amount} now with the Assistance Fund, for HYPE buybacks`],
        links: [...tx, { label: 'Reserve yield', url: `${SITE}/hype/reserve-yield` }],
      });
    }
  }
}

function summarizeMarketAlert(rule: MarketRule, e: MarketEvent): string {
  switch (e.kind) {
    case 'tick':
    case 'spot_tick':
      return `🔔 ${escapeHtml(e.coin)}${e.kind === 'spot_tick' ? ' spot' : ''} ${price(e.px)} · <i>${escapeHtml(rule.name)}</i>`;
    case 'hip3_listing':
      return `🆕 ${escapeHtml(e.coin)} HIP-3 market is live`;
    case 'funding_flip':
      return `🔄 ${escapeHtml(e.coin)} funding turned ${e.sign > 0 ? 'positive' : 'negative'}`;
    case 'listing':
      return `🆕 ${escapeHtml(e.coin)} listed (${e.maxLeverage}x)`;
    case 'leverage':
      return `⚙️ ${escapeHtml(e.coin)} max leverage ${e.from}x → ${e.to}x`;
    case 'cascade':
      return `🚨 ${e.coin === MARKET_WIDE ? 'All markets' : escapeHtml(e.coin)} ${money(e.usd60s)} liquidated in 60s`;
    case 'reserve_yield':
      return e.stage === 'paid' ? `💵 Reserve yield paid: ${money(e.amount)}` : `🔥 Reserve yield to the fund: ${money(e.amount)}`;
  }
}

// ============================================================================
// SERVICE
// ============================================================================

const MARKET_TYPES: AlertRuleType[] = [
  'price_cross',
  'price_move',
  'funding',
  'oi_surge',
  'listing',
  'leverage',
  'liq_cascade',
  'reserve_yield',
  'spot_price_cross',
  'spot_price_move',
  'hip3_listing',
  'funding_flip',
];
const KNOWN_COINS_KEY = 'alerts:market:known_perps';
/** Every HIP-3 market ever seen: it only grows, so one that leaves and comes back is not new. */
const KNOWN_HIP3_KEY = 'alerts:market:known_hip3';
/** Confirmed funding sign per market. Past the TTL without a write (the service down), a day-old sign is not compared. */
const FUNDING_SIGNS_KEY = 'alerts:market:funding_signs';
const FUNDING_SIGNS_TTL_S = 24 * 60 * 60;
/** Hyperliquid sends a HIP-3 frame about every 30 s: three missed and the copy is stale. */
const HIP3_STALE_AFTER_MS = 100_000;
const POLL_MS = 10_000;
/** Payments land once a month; one ledger read a minute is plenty. */
const RY_POLL_MS = 60_000;
/** When each rule last fired on each coin, kept across restarts (see `MarketAlertsService.loadCooldowns`). */
const COOLDOWNS_KEY = 'alerts:market:cooldowns';
/** The longest cooldown of any rule (price_move over 24h): past it an entry holds nothing back. */
const MAX_COOLDOWN_MS = 24 * HOUR;
/** Time of the last ledger entry turned into events, so a restart neither replays nor skips. */
const RY_CURSOR_KEY = 'alerts:market:reserve_yield_cursor';
/**
 * Each read starts this long before the cursor, so a row the indexer commits
 * late (out of time order) still alerts. The rows read twice are absorbed by the
 * engine's per-event dedup (`alert:market:<rule>:<event id>`, claimed in Redis
 * for 24 h, and the in-memory recent-event cache): the id holds the stage, hash
 * and time, so it is the same on every read.
 */
const RY_OVERLAP_MS = 60_000;

/**
 * Feeds market events into an AlertEngine. Rules come from AlertRule and are
 * only active while their Telegram account is still linked to the owner.
 */
export class MarketAlertsService {
  private static instance: MarketAlertsService;
  private readonly cooldowns = new Map<string, number>();
  private cooldownsLoaded = false;
  private tracker: MarketSnapshotTracker | null = null;
  private readonly hip3Tracker = new MarketSnapshotTracker();
  /** Null while no active rule is on a spot token: the spot copy is then not read. */
  private spotTracker: SpotTracker | null = null;
  private spotWanted = false;
  private flips: FundingSignTracker | null = null;
  private knownHip3: Set<string> | null = null;
  private readonly cascades = new CascadeTracker();
  private timer: NodeJS.Timeout | null = null;
  private ryTimer: NodeJS.Timeout | null = null;
  private unsubscribeLiq: (() => void) | null = null;

  private readonly engine = new AlertEngine<MarketEvent, MarketRule>({
    name: 'market',
    loadRules: () => this.loadRules(),
    keys: (e) => ({ id: e.id, wallets: [], coin: e.coin }),
    deliver: (rule, e) => {
      InternalWebSocketServer.getInstance().broadcastAlert(rule.telegramId, formatMarketAlert(rule, e), rule.type);
    },
    summarize: summarizeMarketAlert,
    notify: (telegramId, message) => {
      InternalWebSocketServer.getInstance().broadcastAlert(telegramId, message, 'digest');
    },
  });

  public static getInstance(): MarketAlertsService {
    if (!MarketAlertsService.instance) MarketAlertsService.instance = new MarketAlertsService();
    return MarketAlertsService.instance;
  }

  public start(): void {
    this.engine.start();
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    this.timer.unref?.();
    this.ryTimer = setInterval(() => void this.pollReserveYield(), RY_POLL_MS);
    this.ryTimer.unref?.();
    this.unsubscribeLiq = LiquidationsWebSocketService.getInstance().onProcessedLiquidation((liqs) => {
      const now = Date.now();
      this.engine.ingest(liqs.flatMap((l) => this.cascades.add(l, now)));
    });
    logDeduplicator.info('MarketAlertsService: Started');
  }

  /** Resolves once the alerts sent since the last tick are stored: awaited before Redis is closed. */
  public async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.ryTimer) clearInterval(this.ryTimer);
    this.ryTimer = null;
    this.unsubscribeLiq?.();
    this.unsubscribeLiq = null;
    this.engine.stop();
    await this.saveCooldowns(Date.now());
  }

  /**
   * The cooldowns are the only thing that keeps a standing condition (funding above a rate, a 24h move) from alerting
   * again: its events are new at every tick, so the dedup of the engine never sees them twice. Read before the first
   * event is matched, or every restart would send those alerts again.
   *
   * Throws while Redis does not answer: the engine then has no rule yet and asks again (at its next refresh or event).
   * Little is lost meanwhile, since the market snapshot is read from Redis too, and the stored copy stays whole.
   */
  private async loadCooldowns(): Promise<void> {
    if (this.cooldownsLoaded) return;
    // mget and not get: a missing key is [null], a failed read is null.
    const answer = await redisService.mget([COOLDOWNS_KEY]);
    if (!answer) throw new Error('Redis did not answer, the alert cooldowns are not read yet');
    try {
      for (const [key, ts] of Object.entries(answer[0] ? (JSON.parse(answer[0]) as Record<string, number>) : {})) {
        if (!this.cooldowns.has(key)) this.cooldowns.set(key, ts);
      }
    } catch (error) {
      logDeduplicator.warn('MarketAlertsService: stored cooldowns unreadable, starting without them', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.cooldownsLoaded = true;
  }

  /**
   * Drops the entries that hold nothing back any more, and stores the rest. Never before the stored copy was read, or
   * it would be lost. setIfChanged writes only what changed, and writes again after a failure.
   */
  private async saveCooldowns(now: number): Promise<void> {
    if (!this.cooldownsLoaded) return;
    for (const [key, ts] of this.cooldowns) if (now - ts >= MAX_COOLDOWN_MS) this.cooldowns.delete(key);
    await redisService.setIfChanged(COOLDOWNS_KEY, JSON.stringify(Object.fromEntries(this.cooldowns)), MAX_COOLDOWN_MS / 1000);
  }

  private async poll(): Promise<void> {
    // What the previous tick fired.
    await this.source('cooldowns', () => this.saveCooldowns(Date.now()));
    await this.source('stored state', async () => {
      await this.loadState();
      await this.source('perp snapshot', () => this.pollPerps());
      await this.source('HIP-3 universe', () => this.pollHip3());
      await this.source('spot snapshot', () => this.pollSpot());
      await this.saveState();
    });
  }

  /** One source that fails leaves the others of the same tick running. */
  private async source(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      logDeduplicator.warn(`MarketAlertsService: ${name} unavailable, skipping this tick`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * What the alerts remember across restarts. Throws while Redis does not answer: a failed read taken for "nothing
   * known" would announce or forget everything.
   */
  private async loadState(): Promise<void> {
    if (this.tracker) return;
    // mget and not get: a missing key is [null], a failed read is null.
    const answer = await redisService.mget([KNOWN_COINS_KEY, KNOWN_HIP3_KEY, FUNDING_SIGNS_KEY]);
    if (!answer) throw new Error('Redis did not answer');
    const parse = <T>(raw: string | null): T | null => {
      try {
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        logDeduplicator.warn('MarketAlertsService: a stored state is unreadable, seeding it again');
        return null;
      }
    };
    const [perps, hip3, signs] = [parse<string[]>(answer[0]), parse<string[]>(answer[1]), parse<Record<string, FundingSign>>(answer[2])];
    this.knownHip3 = hip3 ? new Set(hip3) : null;
    this.flips = new FundingSignTracker(new Map(Object.entries(signs ?? {})));
    this.tracker = new MarketSnapshotTracker(perps ?? undefined);
  }

  /** setIfChanged writes only what changed, and writes again after a failure. */
  private async saveState(): Promise<void> {
    if (this.tracker?.coins.length) await redisService.setIfChanged(KNOWN_COINS_KEY, JSON.stringify(this.tracker.coins));
    if (this.knownHip3) await redisService.setIfChanged(KNOWN_HIP3_KEY, JSON.stringify([...this.knownHip3]));
    if (this.flips) await redisService.setIfChanged(FUNDING_SIGNS_KEY, JSON.stringify(this.flips.signs), FUNDING_SIGNS_TTL_S);
  }

  private async pollPerps(): Promise<void> {
    const copy = await readPerpContextsCopy();
    const now = Date.now();
    if (!copy || copy.at === null || now - copy.at > SPOT_PERPS_STALE_AFTER_MS) return;
    const [meta, ctxs] = copy.contexts;
    const rows: PerpRow[] = meta.universe.map((m, i) => ({
      name: m.name,
      maxLeverage: m.maxLeverage,
      isDelisted: m.isDelisted,
      markPx: Number(ctxs[i]?.markPx),
      prevDayPx: Number(ctxs[i]?.prevDayPx),
      funding: Number(ctxs[i]?.funding),
      openInterest: Number(ctxs[i]?.openInterest),
    }));
    const events = this.tracker?.update(rows, now) ?? [];
    this.engine.ingest([...events, ...this.flipEvents(rows.filter((r) => !r.isDelisted && r.markPx > 0), now)]);
  }

  private async pollHip3(): Promise<void> {
    const universe = await Hip3UniverseService.getInstance().getUniverse();
    const now = Date.now();
    if (!universe || universe.liveAt === null || now - universe.liveAt > HIP3_STALE_AFTER_MS) return;
    const rows = hip3Rows(universe.markets);
    // Ticks only: a HIP-3 market has its own listing alert, and no leverage one.
    const events: MarketEvent[] = this.hip3Tracker.update(rows, now).filter((e) => e.kind === 'tick');

    if (this.knownHip3 === null) {
      // First run: every market there is, halted ones included, is already known.
      if (universe.markets.length) this.knownHip3 = new Set(universe.markets.map((m) => m.coin));
    } else {
      for (const r of rows) {
        if (this.knownHip3.has(r.name)) continue;
        this.knownHip3.add(r.name);
        events.push({ kind: 'hip3_listing', id: `hip3:${r.name}`, coin: r.name, ts: now, maxLeverage: r.maxLeverage, px: r.markPx });
      }
    }
    this.engine.ingest([...events, ...this.flipEvents(rows, now)]);
  }

  private flipEvents(rows: { name: string; funding: number; markPx: number }[], now: number): MarketEvent[] {
    const px = new Map(rows.map((r) => [r.name, r.markPx]));
    return (this.flips?.update(rows, now) ?? []).map(({ coin, sign, rate }) => ({
      kind: 'funding_flip',
      id: `flip:${coin}:${sign}:${now}`,
      coin,
      ts: now,
      sign,
      fundingAprPct: rate * 24 * 365 * 100,
      px: px.get(coin) as number,
    }));
  }

  /** The spot copy is large and only the spot rules use it: not read without one. */
  private async pollSpot(): Promise<void> {
    if (!this.spotWanted) {
      // Its prices would be old ones by the time a rule wants them again.
      this.spotTracker = null;
      return;
    }
    const stored = await redisService.mget([SPOT_RAW_KEY, SPOT_RAW_AT_KEY]);
    const now = Date.now();
    if (!stored?.[0] || !(now - Number(stored[1]) <= SPOT_MARKET_STALE_AFTER_MS)) return;
    const [meta, ctxs] = JSON.parse(stored[0]) as [SpotContext, AssetContext[]];
    this.spotTracker ??= new SpotTracker();
    this.engine.ingest(this.spotTracker.update(spotRows(meta, ctxs), now));
  }

  private async pollReserveYield(): Promise<void> {
    try {
      const stored = await redisService.get(RY_CURSOR_KEY);
      // First run: start from now rather than alerting on past payments.
      if (!stored) {
        await redisService.set(RY_CURSOR_KEY, String(Date.now()));
        return;
      }
      const cursor = Number(stored);
      // Oldest first whichever source answers (HypeDexer's /info, else Hyperliquid).
      const readFrom = Math.max(0, cursor - RY_OVERLAP_MS);
      const updates = await readReserveLedger(readFrom);
      const latest = updates.reduce((m, u) => Math.max(m, u.time), cursor);
      const events = reserveYieldEvents(updates, readFrom);
      if (events.length) this.engine.ingest(events);
      if (latest > cursor) await redisService.set(RY_CURSOR_KEY, String(latest));
    } catch (error) {
      logDeduplicator.warn('MarketAlertsService: reserve yield ledger unavailable, skipping this tick', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async loadRules(): Promise<MarketRule[]> {
    await this.loadCooldowns();
    const rows = await prisma.alertRule.findMany({
      where: { isActive: true, type: { in: MARKET_TYPES } },
      select: { id: true, userId: true, type: true, name: true, params: true },
    });
    if (!rows.length) {
      this.spotWanted = false;
      return [];
    }
    // Delivered to the Telegram linked to the owner now, not to the one linked when the rule was made: the site shows
    // the rule as active either way. No linked Telegram = no alert.
    const links = await prismaTelegram.telegramUser.findMany({
      where: { linkedUserId: { in: [...new Set(rows.map((r) => r.userId))] } },
      select: { telegramId: true, linkedUserId: true },
    });
    const telegramOf = new Map(links.map((l) => [l.linkedUserId, l.telegramId.toString()]));
    const live = rows.flatMap((r) => {
      const telegramId = telegramOf.get(r.userId);
      if (!telegramId) return [];
      return [{ id: r.id, telegramId, type: r.type as AlertRuleType, name: r.name, params: r.params as AlertRuleParams[AlertRuleType] }];
    });
    this.spotWanted = live.some((r) => r.type === 'spot_price_cross' || r.type === 'spot_price_move');
    return compileMarketRules(live, this.cooldowns);
  }
}
