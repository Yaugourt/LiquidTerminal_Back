/**
 * What a public good shows to someone who is neither a moderator nor its submitter.
 *
 * The submission form promises that the contacts of the developer (email, Discord, Telegram) and the account that
 * submitted the entry are seen by moderators only. The rows carry them, so every answer a visitor can get goes through
 * `toPublicGood` first. The name of the lead developer stays public: it is shown on the entry.
 */

/** Columns of a public good that never leave the back for a visitor. */
export const PUBLIC_GOOD_PRIVATE_FIELDS = [
  'leadDeveloperContact',
  'discordContact',
  'telegramContact',
  'submitterId',
  'submittedBy',
  'reviewerId',
  'reviewedBy',
  'reviewNotes',
] as const;

export type PublicGoodPrivateField = (typeof PUBLIC_GOOD_PRIVATE_FIELDS)[number];

/** A public good with its private columns removed. Works on any row shape: a column the row lacks is simply absent. */
export function toPublicGood<T extends object>(row: T): Omit<T, PublicGoodPrivateField> {
  const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const key of PUBLIC_GOOD_PRIVATE_FIELDS) delete copy[key];
  return copy as Omit<T, PublicGoodPrivateField>;
}

/** The same for a list. */
export function toPublicGoods<T extends object>(rows: readonly T[]): Array<Omit<T, PublicGoodPrivateField>> {
  return rows.map((row) => toPublicGood(row));
}

/**
 * Columns a submitter never gets back on their own entries: the moderator's internal notes and who reviewed it. What a
 * submitter is told about a refusal is `rejectionReason`, written by the moderator for them (Q290).
 */
export const PUBLIC_GOOD_INTERNAL_FIELDS = ['reviewNotes', 'reviewerId', 'reviewedBy'] as const;

export type PublicGoodInternalField = (typeof PUBLIC_GOOD_INTERNAL_FIELDS)[number];

/** A public good as its submitter sees it: their own contacts stay, the moderator's notes go. */
export function toSubmitterView<T extends object>(row: T): Omit<T, PublicGoodInternalField> {
  const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const key of PUBLIC_GOOD_INTERNAL_FIELDS) delete copy[key];
  return copy as Omit<T, PublicGoodInternalField>;
}

/** The same for a list. */
export function toSubmitterViews<T extends object>(rows: readonly T[]): Array<Omit<T, PublicGoodInternalField>> {
  return rows.map((row) => toSubmitterView(row));
}
