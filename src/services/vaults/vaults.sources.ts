import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidVaultAccountClient } from '../../clients/hyperliquid/vault/vault-account.client';
import { HLP_ADDRESS, HLP_LEDGER_MAX_PAGES, VISIT_LEDGER_MAX_PAGES } from '../../constants/vaults';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { readLentUsdc, readPerpAccount, type PerpAccount } from './vaults.accounts';
import { ReadRefusedError } from './vaults.copies';
import type { InnerVault, LentByAddress } from './vaults.inputs';
import { ledgerStart, readLedger, type LedgerCopy } from './vaults.ledger';
import { readVaultDetails, valueOf, windowOf, type VaultReading } from './vaults.reading';
import type { VisitBudget } from './vaults.weight';

/** The four reads of Hyperliquid the section makes itself (the list and HLP come from the pollers that already read them). */
export interface VaultsUpstream {
  details: (address: string) => Promise<unknown>;
  perpAccount: (address: string) => Promise<unknown>;
  lending: (address: string) => Promise<unknown>;
  ledger: (address: string, startTime: number) => Promise<unknown>;
  /** Is there weight to spare in this minute? */
  hasRoom: () => boolean;
}
export function hyperliquidUpstream(): VaultsUpstream {
  const client = HyperliquidVaultAccountClient.getInstance();
  return {
    details: (address) => client.details(address),
    perpAccount: (address) => client.perpAccount(address),
    lending: (address) => client.lending(address),
    ledger: (address, startTime) => client.ledger(address, startTime),
    hasRoom: hyperliquidHasRoom,
  };
}

const needRoom = (upstream: VaultsUpstream): void => {
  if (!upstream.hasRoom()) throw new ReadRefusedError();
};

/* HLP */

export async function readInner(upstream: VaultsUpstream, addresses: readonly string[]): Promise<InnerVault[]> {
  needRoom(upstream);
  return Promise.all(
    addresses.map(async (address) => {
      const reading = readVaultDetails(await upstream.details(address));
      if (!reading) throw new Error('An inner vault of HLP is not known');
      return {
        address,
        name: reading.name,
        value: valueOf(reading),
        gain30d: windowOf(reading.series.month, 'month')?.gainUsd ?? null,
        gainAll: windowOf(reading.series.allTime, 'allTime')?.gainUsd ?? null,
      };
    })
  );
}

export async function readAccounts(upstream: VaultsUpstream, addresses: readonly string[]): Promise<PerpAccount[]> {
  needRoom(upstream);
  return Promise.all(addresses.map(async (address) => readPerpAccount(await upstream.perpAccount(address), address)));
}

/** A vault whose value is not in its perps account keeps it elsewhere: only those are asked what they lend. */
const ELSEWHERE_FLOOR_USD = 1_000;
const ELSEWHERE_SHARE = 0.05;
export function mayLend(inner: readonly InnerVault[], accounts: readonly PerpAccount[]): string[] {
  return inner
    .filter((vault) => {
      const account = accounts.find(({ address }) => address === vault.address);
      return account !== undefined && vault.value - account.value > Math.max(ELSEWHERE_FLOOR_USD, vault.value * ELSEWHERE_SHARE);
    })
    .map((vault) => vault.address);
}
export async function readEarn(upstream: VaultsUpstream, addresses: readonly string[]): Promise<LentByAddress> {
  needRoom(upstream);
  return Object.fromEntries(await Promise.all(addresses.map(async (address) => [address, readLentUsdc(await upstream.lending(address))])));
}

export function readHlpLedger(upstream: VaultsUpstream, previous: LedgerCopy | null, now: number): Promise<LedgerCopy> {
  return readLedger(previous, HLP_ADDRESS, ledgerStart(now), HLP_LEDGER_MAX_PAGES, (startTime) => {
    needRoom(upstream);
    return upstream.ledger(HLP_ADDRESS, startTime);
  });
}

/* A visit to one vault: under the visits' own budget */

function pay(upstream: VaultsUpstream, budget: VisitBudget, type: string): void {
  needRoom(upstream);
  if (!budget.take(hyperliquidWeight(type))) throw new ReadRefusedError();
}

export async function visitDetails(upstream: VaultsUpstream, budget: VisitBudget, address: string): Promise<VaultReading> {
  pay(upstream, budget, 'vaultDetails');
  const reading = readVaultDetails(await upstream.details(address));
  if (!reading) throw new Error('Hyperliquid knows no vault at this address');
  return reading;
}

export async function visitAccount(upstream: VaultsUpstream, budget: VisitBudget, address: string): Promise<PerpAccount> {
  pay(upstream, budget, 'clearinghouseState');
  return readPerpAccount(await upstream.perpAccount(address), address);
}

/** `since`: about 33 days back, or 0 for a closed vault, whose last movements are older. */
export async function visitLedger(upstream: VaultsUpstream, budget: VisitBudget, address: string, previous: LedgerCopy | null, since: number): Promise<LedgerCopy> {
  return readLedger(previous, address, since, VISIT_LEDGER_MAX_PAGES, async (startTime) => {
    pay(upstream, budget, 'userNonFundingLedgerUpdates');
    const rows = await upstream.ledger(address, startTime);
    // Hyperliquid may weigh this answer by its rows (1 per 20): its rate limit page does not name the type, so count it.
    if (Array.isArray(rows)) budget.add(Math.floor(rows.length / 20));
    return rows;
  });
}
