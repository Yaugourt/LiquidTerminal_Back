import { z } from 'zod';
import { bookSchema, depositorsSchema, drawdownSchema, ledgerWindowsSchema, valueHistorySchema } from './shared';
import { addressSchema, nullableNumber, vaultsBlockSchema, vaultsPageSchema } from './status';

/**
 * `GET /vaults/vault?address=0x..`, in the `{ success: true, data }` envelope. An address that is not one is a 400, one no
 * vault has a 404 `VAULTS_VAULT_UNKNOWN`. A vault is read when somebody opens its page, then kept some minutes: while the
 * read waits, its blocks are `unavailable` with `VAULTS_READ_QUEUED` and the identity already has the figures of the list.
 */

export const vaultIdentitySchema = z.object({
  address: addressSchema,
  /** Written by the leader. */
  name: z.string(),
  leader: addressSchema,
  createdAt: z.number().int(),
  /** A closed vault is in no total. Print "Closed", and no deposit state. */
  closed: z.boolean(),
  /** Null on a closed vault, and until the vault is read. */
  depositsOpen: z.boolean().nullable(),
  valueUsd: z.number(),
  /** Gains, deposits left out. Null on a closed vault that is not read. */
  gains: z.object({ dayUsd: nullableNumber, weekUsd: nullableNumber, monthUsd: nullableNumber, sinceCreationUsd: nullableNumber }),
  /** `reading`: these figures come from this vault's own answer. `list`: from the list of all vaults. */
  from: z.enum(['reading', 'list']),
});

export const vaultTermsSchema = z.object({
  leaderShare: z.number(),
  profitShare: z.number(),
  /** Hyperliquid documentation. */
  lockupDays: z.number().int(),
  /** Positions are closed in proportion on each withdrawal. */
  closesOnWithdraw: z.boolean(),
  /** The leader's text: plain text, never a link, no figure of it is ours. Null when empty. Cut at 600 characters. */
  description: z.string().nullable(),
  descriptionCut: z.boolean(),
});

export const vaultBookSchema = bookSchema.extend({
  /** Vault value less account value, both read apart: null under $5. */
  gapWithVaultUsd: nullableNumber,
});

export const ledgerEventSchema = z.object({
  at: z.number().int(),
  kind: z.enum(['deposit', 'withdrawal', 'creation', 'distribution']),
  usd: z.number(),
  /** Who withdrew. Null on the other kinds: the ledger does not name a depositor ("address not shown"). */
  address: addressSchema.nullable(),
});
export const vaultFlowsSchema = z.object({
  windows: ledgerWindowsSchema,
  /** Per window, the net flow derived from the value series, only when it differs from the ledger's by $5 or more. */
  seriesNetUsd: z.object({ day: nullableNumber, week: nullableNumber, month: nullableNumber }),
  events: z.object({
    /** First time read: about 33 days back, the creation on a closed vault. */
    since: z.number().int(),
    total: z.number().int(),
    /** The 100 newest, newest first. */
    rows: z.array(ledgerEventSchema),
  }),
});

const otherVault = z.object({ address: addressSchema, name: z.string(), valueUsd: z.number(), createdAt: z.number().int() });
/** The other vaults of the leader address, this one left out. 50 rows a list at most, largest first. */
export const sameLeaderSchema = z.object({
  leader: addressSchema,
  open: z.object({ vaults: z.number().int(), usd: z.number(), rows: z.array(otherVault) }),
  /** In no total: no value is given for the group. */
  closed: z.object({ vaults: z.number().int(), rows: z.array(otherVault) }),
});

export const vaultPageSchema = z.object({
  kind: z.literal('user'),
  page: vaultsPageSchema,
  identity: vaultsBlockSchema(vaultIdentitySchema),
  history: vaultsBlockSchema(valueHistorySchema),
  drawdown: vaultsBlockSchema(drawdownSchema),
  terms: vaultsBlockSchema(vaultTermsSchema),
  depositors: vaultsBlockSchema(depositorsSchema),
  positions: vaultsBlockSchema(vaultBookSchema),
  flows: vaultsBlockSchema(vaultFlowsSchema),
  sameLeader: vaultsBlockSchema(sameLeaderSchema),
});
export type VaultPage = z.infer<typeof vaultPageSchema>;

/** HLP and its inner vaults have no page of their own: open the HLP tab. */
export const hlpDoorSchema = z.object({ kind: z.enum(['hlp', 'inner']), address: addressSchema, parent: addressSchema });
export const vaultAnswerSchema = z.discriminatedUnion('kind', [vaultPageSchema, hlpDoorSchema]);
export type VaultAnswer = z.infer<typeof vaultAnswerSchema>;
