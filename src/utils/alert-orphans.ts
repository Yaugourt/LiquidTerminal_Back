/**
 * Pure decision logic for scripts/count-orphan-alerts.ts.
 *
 * A wallet list alert made on the site is two rows in two databases: a `WalletListAlert` (Core) and the
 * `TelegramFillSubscription` it drives (Telegram). An account deleted before the fix of 2026-12-29 took its Core row
 * away and left the subscription, which then passes for an alert made in the bot and keeps firing. An account deleted
 * before the Telegram link was freed also left the link on the Telegram side.
 */

/** The names the site gives to the subscriptions it creates (`subscriptionName` in wallet-list-alert.service.ts). */
export const LIST_ALERT_PREFIX = 'List · ';
/** The site writes the subscription first and its Core row just after: a young one may only be half written. */
export const MIN_AGE_MS = 10 * 60_000;

export interface FillSubscriptionRef {
  id: string;
  name: string;
  isActive: boolean;
  createdAt: Date;
}

export interface TelegramLinkRef {
  id: string;
  linkedUserId: number;
}

export interface AlertOrphanReport {
  listSubscriptions: number;
  /** Subscriptions of the site that no Core row knows any more, by id. */
  orphanSubscriptions: string[];
  /** Those of `orphanSubscriptions` that still send alerts. */
  orphanActive: number;
  /** Left out of the count because they were just created. */
  tooYoung: number;
  links: number;
  /** Telegram accounts linked to a site account that no longer exists, by id. */
  orphanLinks: string[];
  /** Non-null when the figures must not be trusted; the message says why. */
  warning: string | null;
}

/** Above this share of orphans, a wrong database is more likely than old rows. */
const MAX_ORPHAN_RATIO = 0.5;
const MIN_ROWS_FOR_RATIO = 20;

export function findAlertOrphans(params: {
  subscriptions: FillSubscriptionRef[];
  /** `fillSubscriptionId` of every WalletListAlert row. */
  knownSubscriptionIds: ReadonlySet<string>;
  links: TelegramLinkRef[];
  /** Ids of every account of the site. */
  userIds: ReadonlySet<number>;
  now: Date;
}): AlertOrphanReport {
  const { subscriptions, knownSubscriptionIds, links, userIds, now } = params;
  const fromSite = subscriptions.filter((s) => s.name.startsWith(LIST_ALERT_PREFIX));
  const unknown = fromSite.filter((s) => !knownSubscriptionIds.has(s.id));
  const orphans = unknown.filter((s) => now.getTime() - s.createdAt.getTime() >= MIN_AGE_MS);
  const orphanLinks = links.filter((l) => !userIds.has(l.linkedUserId));

  const tooMany = (part: number, all: number) => all >= MIN_ROWS_FOR_RATIO && part > all * MAX_ORPHAN_RATIO;
  let warning: string | null = null;
  if (userIds.size === 0 && (fromSite.length > 0 || links.length > 0)) {
    warning = 'The Core database has no account at all: check DATABASE_URL.';
  } else if (tooMany(orphans.length, fromSite.length) || tooMany(orphanLinks.length, links.length)) {
    warning = 'More than half of the rows look left behind: check that both URLs point at the same environment.';
  }

  return {
    listSubscriptions: fromSite.length,
    orphanSubscriptions: orphans.map((s) => s.id),
    orphanActive: orphans.filter((s) => s.isActive).length,
    tooYoung: unknown.length - orphans.length,
    links: links.length,
    orphanLinks: orphanLinks.map((l) => l.id),
    warning,
  };
}

export interface AlertRuleRef {
  type: string;
  isActive: boolean;
  userId: number;
  params: unknown;
}

/** The rules stored on a named HIP-3 market (`XYZ:TSLA`). */
export interface Hip3RuleReport {
  /** Active and silent today; they start to fire when the market alerts read the HIP-3 markets. */
  willFire: number;
  /** Accounts that own the rules of `willFire`. */
  willFireUsers: number;
  /** The same rules, paused: silent until their owner resumes them. */
  paused: number;
  /** Leverage rules, active or not: nothing fires them on a HIP-3 market. */
  neverFire: number;
}

/** The rule types that take a HIP-3 market and that the native perps alone fed so far. */
export const HIP3_SILENT_TYPES = ['price_cross', 'price_move', 'funding', 'oi_surge'];

export function countHip3Rules(rules: readonly AlertRuleRef[]): Hip3RuleReport {
  const named = rules.filter(({ params }) => {
    const coin = (params as { coin?: unknown } | null)?.coin;
    return typeof coin === 'string' && coin.includes(':');
  });
  const silent = named.filter((r) => HIP3_SILENT_TYPES.includes(r.type));
  const active = silent.filter((r) => r.isActive);
  return {
    willFire: active.length,
    willFireUsers: new Set(active.map((r) => r.userId)).size,
    paused: silent.length - active.length,
    neverFire: named.filter((r) => r.type === 'leverage').length,
  };
}
