import { HIP4_PROTOCOL, HIP4_SUPPLY_EPSILON } from '../../constants/hip4';
import type { Hip4CategoryRow, Hip4Category, Hip4CloseKey, Hip4DeployerRow, Hip4FeeScaleSummary, Hip4GroupSums, Hip4MarketRow, Hip4Totals } from '../../contracts/hip4/digest';
import type { Hip4MarketsCopy, Hip4Outcome, Hip4Question } from '../../contracts/hip4/markets';
import { formatPriceBinaryTitle } from '../../utils/hip4-enrichment.util';
import { quotedMid } from './hip4.contexts';
import { indexOutcomeTemplates, isPlaceholderName, parseDescriptionFields, priceBucketOutcomeName, priceBucketQuestionTitle, renderTemplateTitle, type Hip4TemplateIndex } from '../../utils/hip4-market-names.util';
import { hip4DeployerRegistry, resolveDeployer } from './hip4.registry';

/*
 * The digest of the HIP-4 section: what is known of the markets at one moment, worked out once from the market list
 * copy and the outcome contexts. Pure: no I/O, no clock. A figure no input can give is null, never 0.
 */

/** What the section reads of the context of one side coin (`#<10 x outcome + side>`): the spot poller's copy, parsed. */
export interface Hip4Context {
  /** 24 h volume in contracts (`dayBaseVlm`). */
  dayBaseVlm: number | null;
  /** Contracts of the side in circulation. */
  circulatingSupply: number | null;
  /** Middle of the side's book as Hyperliquid gives it; not always a quote (`quotedMid`). */
  midPx: number | null;
}

/** The contexts of the outcome sides, by coin name. */
export type Hip4Contexts = ReadonlyMap<string, Hip4Context>;

/** The categories the digest always lists, in the order of the mockups; `other` is listed only when a market is in it. */
const CATEGORIES: readonly Hip4Category[] = ['sports', 'price', 'economy', 'recurring'];

/**
 * The category of a market from the name of its template (`template:sportsContestResult`): the protocol's own
 * recurring markets carry a plain label (`Recurring`). A template this version does not know is `other`.
 */
export function categoryOf(templateName: string): Hip4Category {
  const name = templateName.trim().toLowerCase();
  if (name.startsWith('template:sports')) return 'sports';
  if (name.startsWith('template:binaryprice') || name.startsWith('template:pricetouch') || name.startsWith('template:scalarprice')) return 'price';
  if (name.startsWith('template:policyrate') || name.startsWith('template:company')) return 'economy';
  if (name.startsWith('recurring')) return 'recurring';
  return 'other';
}

/** `20261207-1200` (UTC) as epoch ms; null when it is not a real date and time. */
export function parseHip4Time(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const at = Date.UTC(year, month - 1, day, hour, minute);
  const back = new Date(at);
  // A date that does not exist (the 31st of June) is rolled over by Date.UTC: it must come back as it went in.
  return back.getUTCFullYear() === year && back.getUTCMonth() === month - 1 && back.getUTCDate() === day && hour < 24 && minute < 60 ? at : null;
}

/**
 * The keys of a description that give a closing time, the first present and readable one wins: `time` and `expiry` (price
 * markets), `scheduledStart` (a match, a contest: the start, trading is not known to run past it), `scheduledDecision`
 * and `decisionDeadline` (a rate decision). `resolutionDeadline` is NOT one: it is the limit to settle by, months after a
 * tournament's winner is known, not a closing time.
 */
const CLOSE_KEYS: readonly Hip4CloseKey[] = ['time', 'scheduledStart', 'scheduledDecision', 'expiry', 'decisionDeadline'];

/** The closing time of a market from its description, and the key it was read from; both null when no key gives one. */
export function closingOf(description: string): { closesAt: number | null; closesKey: Hip4CloseKey | null } {
  const fields = parseDescriptionFields(description);
  for (const key of CLOSE_KEYS) {
    const value = fields[key];
    const at = value === undefined ? null : parseHip4Time(value);
    if (at !== null) return { closesAt: at, closesKey: key };
  }
  return { closesAt: null, closesKey: null };
}

/**
 * The title of a question: Hyperliquid's own title format of its template filled with the rules of the market, a
 * recurring price bucket's title, the question's own name, or its number when none of them says anything.
 */
export function questionTitleOf(question: Hip4Question, templates: Hip4TemplateIndex): string {
  return renderTemplateTitle(question.name, question.description, templates) ?? priceBucketQuestionTitle(question.description) ?? (isPlaceholderName(question.name) ? null : question.name.trim()) ?? `Question #${question.id}`;
}

/** The title of an outcome that no question lists: as a question's, plus the protocol's older `class:priceBinary` markets. */
export function outcomeTitleOf(outcome: Hip4Outcome, templates: Hip4TemplateIndex): string {
  const rendered = renderTemplateTitle(outcome.name, outcome.description, templates);
  if (rendered) return rendered;
  const fields = parseDescriptionFields(outcome.description);
  const target = Number(fields.targetPrice);
  if (fields.class === 'priceBinary' && fields.underlying && fields.targetPrice !== undefined && Number.isFinite(target)) return formatPriceBinaryTitle(fields.underlying, target, fields.expiry);
  return isPlaceholderName(outcome.name) ? `Outcome #${outcome.id}` : outcome.name.trim();
}

/** The supplies of the two sides of one outcome, contracts; null where the context has none. */
export interface SideSupplies {
  yes: number | null;
  no: number | null;
}

/**
 * USDC locked in a market, by our own method (the answer says so: `method: 'ours'`), which matches the package's figure
 * to the dollar on the recorded reading (1,198,144 USDC; the naive sum of the Yes supplies is 2.08 million):
 * - an isolated outcome locks the supply of its Yes side;
 * - a question locks the sum of the supplies of the No side of its outcomes, plus the difference between the Yes and the
 *   No supply of any one of them, which is the same for every outcome of the question (verified on 36 questions of 36).
 * Null when a supply is missing, when a question has no outcome, or when the difference is not the same everywhere (the
 * method does not hold, so no number is made up).
 */
export function collateralOf(kind: 'question' | 'outcome', outcomes: readonly SideSupplies[]): number | null {
  if (outcomes.length === 0) return null;
  if (kind === 'outcome') return outcomes[0].yes;
  let noSum = 0;
  let difference: number | null = null;
  for (const { yes, no } of outcomes) {
    if (yes === null || no === null) return null;
    const gap = yes - no;
    if (difference === null) difference = gap;
    else if (Math.abs(gap - difference) > HIP4_SUPPLY_EPSILON) return null;
    noSum += no;
  }
  return difference === null ? null : noSum + difference;
}

/** The sum of the 24 h contracts of side 0 of each outcome; null when a context is missing. */
function contractsOf(volumes: readonly (number | null)[]): number | null {
  if (volumes.length === 0 || volumes.some((volume) => volume === null)) return null;
  return (volumes as number[]).reduce((sum, volume) => sum + volume, 0);
}

/** One market while it is built: the row and the outcomes the group sums are made of. */
interface Built {
  row: Hip4MarketRow;
  outcomes: readonly Hip4Outcome[];
}

/** The digest of one reading of the market list and of the contexts. */
/** One outcome within its market. */
export interface Hip4OutcomeInfo {
  kind: Hip4MarketRow['kind'];
  marketId: number;
  /** Its name within its question; null when the outcome is the market itself. */
  name: string | null;
  /** True for the residual outcome of a question ("Other"). */
  fallback: boolean;
  /** 24 h volume of its Yes side, contracts; null without a context. */
  contracts24h: number | null;
  /** Mid of its Yes side, null when nobody really quotes it (`quotedMid`). */
  mid: number | null;
}

export interface Hip4Digest {
  /** Every open market, questions first then isolated outcomes, each in the order of the list. */
  markets: Hip4MarketRow[];
  totals: Hip4Totals;
  /** The four known categories, then `other` when a market is in it; the one with the most contracts first. */
  byCategory: Hip4CategoryRow[];
  /** Every registry entry (an entry with no open market keeps its row), `protocol`, and any name that markets carry and the registry does not list; the one with the most contracts first. */
  byDeployer: Hip4DeployerRow[];
  /** The deployer names of Hyperliquid's registry, in its spelling (`hip4DeployerRegistry`). */
  registry: string[];
  /** Outcome id to the deployer of its market: how a fill's coin is attributed (`deployerOfFill`). */
  deployerByOutcome: ReadonlyMap<number, string>;
  /** Every outcome of every market: which market it belongs to, its name there and its contracts. */
  outcomeInfo: ReadonlyMap<number, Hip4OutcomeInfo>;
  /** Named and fallback outcome id to its question id: they are not markets of their own. */
  questionOfOutcome: ReadonlyMap<number, number>;
  /** Every outcome the list holds. */
  outcomeIds: ReadonlySet<number>;
  /** Questions whose outcomes name more than one deployer: the row carries the fallback's. Expected to be empty. */
  mixedDeployerQuestions: number[];
}

/** The sum of the known values; null when there are some and none is known, 0 when there is none to know (and the contexts exist). */
export function sumKnown(values: readonly (number | null)[], contextsRead: boolean): number | null {
  if (values.length === 0) return contextsRead ? 0 : null;
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

function groupSums(built: readonly Built[], contextsRead: boolean, total: number | null): Hip4GroupSums {
  const contracts24h = sumKnown(built.map((market) => market.row.contracts24h), contextsRead);
  return {
    marketsOpen: built.length,
    outcomesOpen: built.reduce((sum, market) => sum + market.row.outcomeCount, 0),
    contracts24h,
    shareOfContracts: contracts24h !== null && total !== null && total > 0 ? contracts24h / total : null,
  };
}

/** The most contracts first (unknown last), then the name. */
function byContractsThenName<T extends Hip4GroupSums>(label: (row: T) => string) {
  return (a: T, b: T): number => (b.contracts24h ?? -1) - (a.contracts24h ?? -1) || label(a).localeCompare(label(b));
}

function feeScaleSummary(outcomes: readonly Hip4Outcome[]): Hip4FeeScaleSummary | null {
  if (outcomes.length === 0) return null;
  const scales = outcomes.map((outcome) => outcome.feeScale).filter((scale): scale is number => scale !== null);
  return { min: scales.length > 0 ? Math.min(...scales) : null, max: scales.length > 0 ? Math.max(...scales) : null, atOne: scales.filter((scale) => scale === 1).length, absent: outcomes.length - scales.length };
}

/**
 * The digest. `contexts` is null when the spot poller's copy holds none: no market then has contracts or collateral.
 * A question's outcomes are its named outcomes and its fallback; an outcome that no question lists is a market of its
 * own. A question listing no outcome the list holds is not a market.
 */
export function buildHip4Digest({ copy, contexts }: { copy: Hip4MarketsCopy; contexts: Hip4Contexts | null }): Hip4Digest {
  const templates = indexOutcomeTemplates(copy.templates?.rows ?? []);
  const registry = hip4DeployerRegistry(copy.deployers);
  const outcomes = new Map(copy.outcomes.map((outcome) => [outcome.id, outcome]));
  const contextOf = (outcome: number, side: 0 | 1): Hip4Context | null => contexts?.get(`#${outcome * 10 + side}`) ?? null;
  const volumeOf = (outcome: number): number | null => contextOf(outcome, 0)?.dayBaseVlm ?? null;
  const suppliesOf = (outcome: number): SideSupplies => ({ yes: contextOf(outcome, 0)?.circulatingSupply ?? null, no: contextOf(outcome, 1)?.circulatingSupply ?? null });

  const questionOfOutcome = new Map<number, number>();
  const built: Built[] = [];
  const mixedDeployerQuestions: number[] = [];

  for (const question of copy.questions) {
    const members = [...question.named, ...(question.fallback === null ? [] : [question.fallback])].filter((id) => outcomes.has(id));
    if (members.length === 0) continue;
    for (const id of members) questionOfOutcome.set(id, question.id);
    const held = members.map((id) => outcomes.get(id) as Hip4Outcome);
    const deployers = new Set(held.map((outcome) => resolveDeployer(outcome.venue, registry)));
    if (deployers.size > 1) mixedDeployerQuestions.push(question.id);
    // The fallback's deployer when they disagree, else the first outcome's: a question has one deployer.
    const lead = (question.fallback !== null ? outcomes.get(question.fallback) : undefined) ?? held[0];
    built.push({
      outcomes: held,
      row: {
        kind: 'question',
        id: question.id,
        title: questionTitleOf(question, templates),
        category: categoryOf(question.name),
        deployer: resolveDeployer(lead.venue, registry),
        outcomeCount: held.length,
        contracts24h: contractsOf(members.map(volumeOf)),
        collateralUsdc: collateralOf('question', members.map(suppliesOf)),
        ...closingOf(question.description),
        feeScale: held.find((outcome) => outcome.feeScale !== null)?.feeScale ?? null,
      },
    });
  }
  for (const outcome of copy.outcomes) {
    if (questionOfOutcome.has(outcome.id)) continue;
    built.push({
      outcomes: [outcome],
      row: {
        kind: 'outcome',
        id: outcome.id,
        title: outcomeTitleOf(outcome, templates),
        category: categoryOf(outcome.name),
        deployer: resolveDeployer(outcome.venue, registry),
        outcomeCount: 1,
        contracts24h: contractsOf([volumeOf(outcome.id)]),
        collateralUsdc: collateralOf('outcome', [suppliesOf(outcome.id)]),
        ...closingOf(outcome.description),
        feeScale: outcome.feeScale,
      },
    });
  }

  const contextsRead = contexts !== null;
  const contracts24h = sumKnown(built.map((market) => market.row.contracts24h), contextsRead);
  const deployerByOutcome = new Map<number, string>();
  const outcomeInfo = new Map<number, Hip4OutcomeInfo>();
  const fallbacks = new Set(copy.questions.map((question) => question.fallback));
  const questionRules = new Map(copy.questions.map((question) => [question.id, question.description]));
  for (const market of built) {
    const { kind, id: marketId } = market.row;
    for (const outcome of market.outcomes) {
      deployerByOutcome.set(outcome.id, market.row.deployer);
      // A recurring price market lists `index:N` outcomes: their names are the price ranges of the question's thresholds.
      const name = kind === 'question' ? (priceBucketOutcomeName(questionRules.get(marketId), outcome.description) ?? outcomeTitleOf(outcome, templates)) : null;
      outcomeInfo.set(outcome.id, { kind, marketId, name, fallback: fallbacks.has(outcome.id), contracts24h: volumeOf(outcome.id), mid: quotedMid(contextOf(outcome.id, 0)) });
    }
  }

  const categories = [...CATEGORIES, ...(built.some((market) => market.row.category === 'other') ? (['other'] as const) : [])];
  const byCategory = categories
    .map((category) => ({ category, ...groupSums(built.filter((market) => market.row.category === category), contextsRead, contracts24h) }))
    .sort(byContractsThenName((row) => row.category));

  const names = [...registry, HIP4_PROTOCOL];
  for (const market of built) if (!names.includes(market.row.deployer)) names.push(market.row.deployer);
  const byDeployer = names
    .map((deployer) => {
      const own = built.filter((market) => market.row.deployer === deployer);
      return {
        deployer,
        inRegistry: registry.includes(deployer),
        ...groupSums(own, contextsRead, contracts24h),
        feeScale: feeScaleSummary(own.flatMap((market) => market.outcomes)),
      };
    })
    .sort(byContractsThenName((row) => row.deployer));

  return {
    markets: built.map((market) => market.row),
    totals: {
      marketsOpen: built.length,
      questions: built.filter((market) => market.row.kind === 'question').length,
      isolated: built.filter((market) => market.row.kind === 'outcome').length,
      outcomesOpen: built.reduce((sum, market) => sum + market.row.outcomeCount, 0),
      contracts24h,
      marketsWithoutContext: contextsRead ? built.filter((market) => market.row.contracts24h === null).length : built.length,
      collateralUsdc: sumKnown(built.map((market) => market.row.collateralUsdc), contextsRead),
    },
    byCategory,
    byDeployer,
    registry,
    deployerByOutcome,
    outcomeInfo,
    questionOfOutcome,
    outcomeIds: new Set(outcomes.keys()),
    mixedDeployerQuestions,
  };
}
