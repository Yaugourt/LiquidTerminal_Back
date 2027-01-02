import { HIP4_CANDLES_STALE_AFTER_MS, HIP4_CANDLES_WINDOW_MS, HIP4_PROTOCOL } from '../../constants/hip4';
import type { Hip4MarketRow } from '../../contracts/hip4/digest';
import type {
  Hip4MarketCandles,
  Hip4MarketHead,
  Hip4MarketOutcome,
  Hip4MarketOutcomes,
  Hip4MarketPage,
  Hip4MarketResult,
  Hip4MarketRules,
  Hip4SidePrice,
} from '../../contracts/hip4/market-page';
import type { Hip4MarketsCopy, Hip4Outcome } from '../../contracts/hip4/markets';
import type { Hip4SettledRow } from '../../contracts/hip4/settled';
import { HIP4_REASON, type Hip4Reason } from '../../contracts/hip4/status';
import { indexOutcomeTemplates, parseDescriptionFields, renderSideName, renderTemplateRules, templateIdOf } from '../../utils/hip4-market-names.util';
import { blockNeedingAll, missingPart, required, unavailableBecause } from '../perps/perps.overview';
import type { Hip4CandlesState } from './hip4.candles';
import { parseHip4Time, type Hip4Digest } from './hip4.digest';
import { contextsPart, gate, marketsPart, rowsPart, templatesPart, type Hip4BlockInput } from './hip4.parts';
import { hip4LeadOutcomes, hip4Price, type Hip4LastTrades } from './hip4.price';
import { hip4DeployerEntries, hip4MarketRegistry, type Hip4MarketRef } from './hip4.registry';
import { hip4StatusAt } from './hip4.rows';
import { storeParts, type Hip4SettledView } from './hip4.settled';

/*
 * The page of one market: which market an address names, and the blocks of `GET /hip4/market/:kind/:id`, built from the
 * market list, the digest, the last trades and the results held. Pure: no I/O, no clock but the one given.
 */

export interface Hip4MarketPageInput extends Hip4BlockInput {
  /** The settlement tracker's switch. */
  enabled: boolean;
  /** Null when the store of results holds nothing or cannot be read. */
  view: Hip4SettledView | null;
  trades: Hip4LastTrades;
}

/** What an address names: a market the list holds, or one only its results remain of; both with their results held. */
export type Hip4MarketTarget = { listed: boolean; ref: Hip4MarketRef; results: Hip4SettledRow[] };

const byOutcome = (a: Hip4SettledRow, b: Hip4SettledRow): number => a.outcomeId - b.outcomeId;

const resultsOf = (view: Hip4SettledView | null, ref: Hip4MarketRef): Hip4SettledRow[] =>
  (view?.rows ?? []).filter((row) => row.market.kind === ref.kind && row.market.id === ref.id).sort(byOutcome);

/**
 * The market `asked` names: a named outcome of a question stands for its question, listed or settled. Null when neither
 * the list nor the results know the pair.
 */
export function resolveHip4Market(digest: Hip4Digest | null, view: Hip4SettledView | null, asked: Hip4MarketRef): Hip4MarketTarget | null {
  const listedAs = digest ? hip4MarketRegistry(digest.markets, digest.questionOfOutcome) : null;
  const listed = listedAs?.(asked.kind, asked.id);
  if (listed) return { listed: true, ref: listed, results: resultsOf(view, listed) };
  let ref = asked;
  if (asked.kind === 'outcome') {
    // A named outcome that has left the list: its result says which question it belonged to.
    const own = view?.rows.find((row) => row.outcomeId === asked.id);
    if (!own) return null;
    ref = own.market;
    const question = listedAs?.(ref.kind, ref.id);
    if (question) return { listed: true, ref: question, results: resultsOf(view, question) };
  }
  const results = resultsOf(view, ref);
  return results.length > 0 ? { listed: false, ref, results } : null;
}

/** A market's place among `markets` by a measure, the largest first, ties to the kind and the number; null without the measure. */
function rankOf(markets: readonly Hip4MarketRow[], market: Hip4MarketRow, measure: (row: Hip4MarketRow) => number | null): number | null {
  const own = measure(market);
  if (own === null) return null;
  const ahead = markets.filter((row) => {
    const value = measure(row);
    return value !== null && (value > own || (value === own && (row.kind.localeCompare(market.kind) || row.id - market.id) < 0));
  });
  return ahead.length + 1;
}

/** The rules of a listed market as its question or its outcome writes them. */
function sourceOf(copy: Hip4MarketsCopy, ref: Hip4MarketRef): { name: string; description: string } {
  const source = ref.kind === 'question' ? copy.questions.find((question) => question.id === ref.id) : copy.outcomes.find((outcome) => outcome.id === ref.id);
  return required(source ?? null);
}

const DEADLINE_KEYS = ['resolutionDeadline', 'decisionDeadline'] as const;

function deadlineOf(description: string): Hip4MarketHead['deadline'] {
  const fields = parseDescriptionFields(description);
  for (const key of DEADLINE_KEYS) {
    const at = parseHip4Time(fields[key] ?? '');
    if (at !== null) return { at, key };
  }
  return null;
}

/** The deployer with its address in the registry the list carries, or why there is none. */
function deployerOf(name: string | null, copy: Hip4MarketsCopy | null): Hip4MarketHead['deployer'] {
  const none = (reason: Hip4Reason) => ({ name, address: null, reason });
  if (name === null) return none(HIP4_REASON.NOT_KEPT_AFTER_SETTLEMENT);
  if (name === HIP4_PROTOCOL) return none(HIP4_REASON.NOT_A_REGISTRY_ENTRY);
  if (!copy) return none(HIP4_REASON.MARKETS_NO_COPY);
  const entry = hip4DeployerEntries(copy.deployers).find((deployer) => deployer.venue === name);
  return entry ? { name, address: entry.address, reason: null } : none(HIP4_REASON.NOT_A_REGISTRY_ENTRY);
}

function listedHead(digest: Hip4Digest, copy: Hip4MarketsCopy, ref: Hip4MarketRef): Hip4MarketHead {
  const market = required(digest.markets.find((row) => row.kind === ref.kind && row.id === ref.id) ?? null);
  const members = [...digest.outcomeInfo.values()].filter((info) => info.kind === ref.kind && info.marketId === ref.id);
  return {
    ...ref,
    title: market.title,
    category: market.category,
    deployer: deployerOf(market.deployer, copy),
    state: hip4StatusAt(market.closesAt, copy.readAt),
    closesAt: market.closesAt,
    closesKey: market.closesKey,
    deadline: deadlineOf(sourceOf(copy, ref).description),
    namedOutcomes: ref.kind === 'question' ? members.filter((info) => !info.fallback).length : null,
    contracts24h: market.contracts24h,
    contractsRank: rankOf(digest.markets, market, (row) => row.contracts24h),
    collateralUsdc: market.collateralUsdc,
    collateralRank: rankOf(digest.markets, market, (row) => row.collateralUsdc),
    marketsOpen: digest.markets.length,
  };
}

/** A settled market's head, from what its results kept of it. */
function settledHead(results: readonly Hip4SettledRow[], copy: Hip4MarketsCopy | null, ref: Hip4MarketRef): Hip4MarketHead {
  const first = <T>(read: (row: Hip4SettledRow) => T | null): T | null => results.map(read).find((value) => value !== null) ?? null;
  return {
    ...ref,
    title: first((row) => row.title),
    category: first((row) => row.category),
    deployer: deployerOf(first((row) => row.deployer), copy),
    state: 'settled',
    closesAt: first((row) => row.closesAt),
    closesKey: first((row) => row.closesKey),
    deadline: null,
    namedOutcomes: null,
    contracts24h: null,
    contractsRank: null,
    collateralUsdc: null,
    collateralRank: null,
    marketsOpen: null,
  };
}

/** The price of each side from the outcome's last trade, or why the page shows none. */
function sidePrices(outcomeId: number, name: string | null, trades: Hip4LastTrades, withheld: typeof HIP4_REASON.MARKET_CLOSED | typeof HIP4_REASON.OUTCOME_SETTLED | null): [Hip4SidePrice, Hip4SidePrice] {
  const { value, kind, at, complement, reason } = hip4Price({ outcomeId, name }, trades);
  if (withheld !== null || value === null) {
    const none = { value: null, kind: null, at: null, complement: false, reason: withheld ?? reason };
    return [none, none];
  }
  return [
    { value, kind, at, complement, reason: null },
    // The second side of the same book: 1 minus the first, to eight decimals as the first is.
    { value: Math.round((1 - value) * 1e8) / 1e8, kind, at, complement: !complement, reason: null },
  ];
}

function outcomesData(input: Hip4MarketPageInput, ref: Hip4MarketRef): Hip4MarketOutcomes {
  const digest = required(input.digest);
  const copy = required(input.copy);
  const market = required(digest.markets.find((row) => row.kind === ref.kind && row.id === ref.id) ?? null);
  const closed = hip4StatusAt(market.closesAt, copy.readAt) === 'awaiting';
  const listed = new Map(copy.outcomes.map((outcome) => [outcome.id, outcome]));
  const settled = new Set(ref.kind === 'question' ? (copy.questions.find((question) => question.id === ref.id)?.settledNamed ?? []) : []);

  const rows: Hip4MarketOutcome[] = [...digest.outcomeInfo]
    .filter(([, info]) => info.kind === ref.kind && info.marketId === ref.id)
    .map(([outcomeId, info]) => {
      const outcome = required<Hip4Outcome>(listed.get(outcomeId) ?? null);
      const isSettled = settled.has(outcomeId);
      const prices = sidePrices(outcomeId, info.name, input.trades, isSettled ? HIP4_REASON.OUTCOME_SETTLED : closed ? HIP4_REASON.MARKET_CLOSED : null);
      const side = (index: 0 | 1) => ({ coin: `#${outcomeId * 10 + index}`, name: renderSideName(outcome.sides[index] ?? '', outcome.description), price: prices[index] });
      return {
        outcomeId,
        name: info.name,
        fallback: info.fallback,
        settled: isSettled,
        contracts24h: info.contracts24h,
        share: info.contracts24h !== null && market.contracts24h !== null && market.contracts24h > 0 ? info.contracts24h / market.contracts24h : null,
        sides: [side(0), side(1)],
      } satisfies Hip4MarketOutcome;
    })
    .sort((a, b) => Number(a.fallback) - Number(b.fallback) || (b.contracts24h ?? -1) - (a.contracts24h ?? -1) || a.outcomeId - b.outcomeId);

  return {
    rows,
    leadOutcomeId: required(hip4LeadOutcomes(digest.outcomeInfo).get(`${ref.kind}:${ref.id}`) ?? null).outcomeId,
    sum: ref.kind === 'question' ? { value: null, reason: closed ? HIP4_REASON.MARKET_CLOSED : HIP4_REASON.BOOKS_NOT_BUILT } : null,
  };
}

/** A key or a template id in words: `scheduledStart` is "Scheduled start". */
function inWords(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The line some templates end with for programs (`metadata=category:...|subCategory:...`): not a sentence of the rules. */
const RULES_MACHINE_LINE = /\s*\bmetadata=category:[^\n]*\s*$/;

function rulesData(digest: Hip4Digest, copy: Hip4MarketsCopy, ref: Hip4MarketRef): Hip4MarketRules {
  const { name, description } = sourceOf(copy, ref);
  const templates = indexOutcomeTemplates(copy.templates?.rows ?? []);
  const id = templateIdOf(name);
  const text = id === null ? null : (renderTemplateRules(name, description, templates)?.replace(RULES_MACHINE_LINE, '') ?? null);
  // With the template read, its types say which values are dates; without it, what reads as one.
  const types = id === null ? undefined : templates.get(id)?.keywordTypes;
  const times = Object.entries(parseDescriptionFields(description)).flatMap(([key, value]) => {
    const at = !types || types[key] === 'dateTime' ? parseHip4Time(value) : null;
    return at === null ? [] : [{ key, label: inWords(key), at }];
  });
  const feeScale = required(digest.markets.find((row) => row.kind === ref.kind && row.id === ref.id) ?? null).feeScale;
  return {
    template: id === null ? null : { id, label: inWords(id) },
    text,
    templatesReadAt: id === null ? null : (copy.templates?.readAt ?? null),
    textReason: id === null ? HIP4_REASON.NO_TEMPLATE : text === null ? HIP4_REASON.TEMPLATE_NOT_RENDERED : null,
    raw: description,
    times,
    feeScale,
    feeScaleReason: feeScale === null ? HIP4_REASON.FEE_SCALE_ABSENT : null,
  };
}

/** What the page showed of the open market and nothing holds once it has settled. */
const GONE: Hip4MarketResult['gone'] = [
  ...(['rules', 'sideNames', 'deadline', 'feeScale'] as const).map((figure) => ({ figure, reason: HIP4_REASON.NOT_KEPT_AFTER_SETTLEMENT })),
  ...(['book', 'contracts24h', 'collateral', 'rank'] as const).map((figure) => ({ figure, reason: HIP4_REASON.NOT_TRADED_AFTER_SETTLEMENT })),
  ...(['lifeTrades', 'lifeNotional', 'lifeUsers'] as const).map((figure) => ({ figure, reason: HIP4_REASON.LIFE_FIGURES_NOT_HELD })),
];

/**
 * The page of the market `target`, asked for as `asked`.
 *
 * - A listed market: `head`, `outcomes` and `rules` are made of the market list (`unavailable` without it, `stale` past
 *   three minutes); the contexts, the unread rows and the template registry are optional inputs, as on the tabs.
 *   `result` holds what the store has of its outcomes, else says why it has nothing.
 * - A settled one: `head` and `result` are made of the store of results; `outcomes` and `rules` are gone with the
 *   market, and `result.gone` says what else is. Without the market list they are `partial`: nothing then says that
 *   the market has left it.
 * - After the closing time of a listed market no side has a price and a question has no sum.
 */
export function buildHip4MarketPage(input: Hip4MarketPageInput, asked: Hip4MarketRef, target: Hip4MarketTarget): Hip4MarketPage {
  const { copy, digest, contextsAt, view, enabled, now } = input;
  const { ref, results, listed } = target;
  const store = storeParts(view, enabled, now);
  const asOf = { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null };
  const resultData = (gone: Hip4MarketResult['gone']) => (): Hip4MarketResult => ({ rows: results, gone });

  if (!listed) {
    const optional = copy ? store.optional : [...store.optional, missingPart(HIP4_REASON.MARKETS_NO_COPY)];
    return {
      asOf,
      asked,
      head: blockNeedingAll([store.needed], () => settledHead(results, copy, ref), optional),
      outcomes: unavailableBecause(HIP4_REASON.MARKET_SETTLED),
      rules: unavailableBecause(HIP4_REASON.MARKET_SETTLED),
      result: blockNeedingAll([store.needed], resultData(GONE), optional),
    };
  }

  const markets = marketsPart(copy, now);
  const contexts = contextsPart(contextsAt, digest, now);
  const rows = rowsPart(copy);
  const templates = templatesPart(copy, now);
  // With no result held, the store's own reason when it cannot say, else that there is none.
  const noResult = results.length > 0 ? store.needed : store.needed.status === 'unavailable' ? store.needed : missingPart(HIP4_REASON.NO_RESULT);
  return {
    asOf,
    asked,
    head: blockNeedingAll([markets], () => listedHead(required(digest), required(copy), ref), [contexts, ...rows, ...templates]),
    outcomes: blockNeedingAll([markets], () => outcomesData(input, ref), [contexts, ...rows, ...templates]),
    rules: blockNeedingAll([markets], () => rulesData(required(digest), required(copy), ref), templates),
    result: blockNeedingAll([noResult], resultData([]), store.optional),
  };
}

/** What a candles answer is made of: the market, the outcome, and what is held of its first side's coin. */
export interface Hip4CandlesInput {
  market: Hip4MarketRef;
  asked: Hip4MarketRef;
  outcomeId: number;
  state: Hip4CandlesState;
  enabled: boolean;
  /** A settled outcome: no source serves its candles any more, so only a copy held can be shown. */
  settled: boolean;
  now: number;
}

/** The candles of `GET /hip4/market/:kind/:id/candles`, from the copy held. */
export function buildHip4Candles({ market, asked, outcomeId, state, enabled, settled, now }: Hip4CandlesInput): Hip4MarketCandles {
  const { copy, failed } = state;
  const missing = !enabled ? HIP4_REASON.CANDLES_OFF : copy ? null : settled ? HIP4_REASON.CANDLES_NOT_SERVED_SETTLED : failed ? HIP4_REASON.CANDLES_FAILED : HIP4_REASON.CANDLES_NOT_READ;
  const part = () => {
    const held = required(copy);
    const stale = now - held.readAt > HIP4_CANDLES_STALE_AFTER_MS;
    return gate(stale ? 'stale' : 'ok', held.readAt, stale ? [HIP4_REASON.CANDLES_STALE] : [], held.sources);
  };
  const from = now - HIP4_CANDLES_WINDOW_MS;
  return {
    market,
    asked,
    outcomeId,
    coin: `#${outcomeId * 10}`,
    interval: '1h',
    windowMs: HIP4_CANDLES_WINDOW_MS,
    candles: missing !== null ? unavailableBecause(missing) : blockNeedingAll([part()], () => ({ rows: required(copy).rows.filter((candle) => candle.t >= from) })),
  };
}
