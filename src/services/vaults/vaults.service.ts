import { VAULTS_DIGEST_KEY, VAULTS_DIGEST_META_KEY, type VaultsDigest, type VaultsDigestMeta } from '../../clients/hyperliquid/vault/vaults.digest';
import {
  ACCOUNTS_CADENCE,
  copyKey,
  EARN_CADENCE,
  HLP_ADDRESS,
  HLP_COPY_TTL_S,
  HLP_DETAILS_KEY,
  HLP_LEDGER_CADENCE,
  INNER_CADENCE,
  PAGE_MEMO_MS,
  vaultKey,
  VISIT_ACCOUNT_CADENCE,
  VISIT_COPY_TTL_S,
  VISIT_DETAIL_CADENCE,
  VISIT_LEDGER_CADENCE,
} from '../../constants/vaults';
import type { VaultsBlock } from '../../contracts/vaults/status';
import type { UserVaultsQuery } from '../../schemas/vaults.schema';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { vaultsEnabled } from '../../utils/vaults-switches';
import type { SerializedAnswer } from '../perps/perps.markets';
import type { PerpAccount } from './vaults.accounts';
import type { Copy } from './vaults.blocks';
import { parsedCopy, redisStorage, RenewedCopies, type CopyStorage } from './vaults.copies';
import { buildDirectory, type Directory, type ListCopy } from './vaults.directory';
import { buildHlp } from './vaults.hlp';
import type { InnerVault, LentByAddress, VaultsInputs } from './vaults.inputs';
import { ledgerStart, type LedgerCopy } from './vaults.ledger';
import { buildOverview } from './vaults.overview';
import { readVaultDetails, summaryOf, type VaultReading, type VaultSummary } from './vaults.reading';
import { isKept, redisReadings, type ReadingStore } from './vaults.readings';
import { hyperliquidUpstream, mayLend, readAccounts, readEarn, readHlpLedger, readInner, visitAccount, visitDetails, visitLedger, type VaultsUpstream } from './vaults.sources';
import { buildUserPanels, buildUserVaults } from './vaults.user-vaults';
import { buildVault } from './vaults.vault';
import { VisitBudget } from './vaults.weight';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface VaultsServiceDeps {
  storage: CopyStorage;
  readings: ReadingStore;
  upstream: VaultsUpstream;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): VaultsServiceDeps => ({ storage: redisStorage, readings: redisReadings, upstream: hyperliquidUpstream(), enabled: vaultsEnabled, now: Date.now });

export type VaultOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown' } | { kind: 'unavailable' };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const hasData = (answer: object): boolean => Object.entries(answer).some(([name, block]) => name !== 'page' && (block as VaultsBlock<unknown>).data !== null);

interface Shared {
  directory: Directory | null;
  hlp: Copy<VaultReading> | null;
}

/**
 * The answers of `GET /vaults/*`. The list of all vaults and HLP come from the copies their pollers keep; the largest user
 * vaults from the readings the loop makes (`vaults.read-loop.ts`); the rest of the HLP page and the page of one vault are
 * copies renewed by the request that needs them. Nothing a visitor does reads the list or HLP again.
 */
export class VaultsPagesService {
  private static instance: VaultsPagesService;

  private readonly copies: RenewedCopies;
  private readonly budget: VisitBudget;
  private readonly held = new Map<string, { until: number; answer: SerializedAnswer }>();
  private shared: { until: number; value: Promise<Shared> } | null = null;
  private list: { hash: string; digest: VaultsDigest } | null = null;
  private lastReadings = new Map<string, VaultSummary>();
  private panels: { of: Directory | null; built: ReturnType<typeof buildUserPanels> } | null = null;

  constructor(private readonly deps: VaultsServiceDeps = defaultDeps()) {
    this.copies = new RenewedCopies(deps.storage, deps.now);
    this.budget = new VisitBudget(deps.now);
  }

  public static getInstance(): VaultsPagesService {
    if (!VaultsPagesService.instance) VaultsPagesService.instance = new VaultsPagesService();
    return VaultsPagesService.instance;
  }

  /** Null when the section is off or no block has data (a 503). */
  public overview(): Promise<SerializedAnswer | null> {
    return this.page('overview', async () => {
      const shared = await this.common();
      return buildOverview({ ...this.inputs(shared), hlpLedger: await this.hlpLedger() });
    });
  }

  public hlp(allPositions: boolean): Promise<SerializedAnswer | null> {
    return this.page(allPositions ? 'hlp-all' : 'hlp', async () => {
      const shared = await this.common();
      const addresses = shared.hlp?.data.inner ?? [];
      const [hlpLedger, inner, accounts] = await Promise.all([
        this.hlpLedger(),
        addresses.length > 0 ? this.copies.get<InnerVault[]>(copyKey('inner'), INNER_CADENCE, HLP_COPY_TTL_S, () => readInner(this.deps.upstream, addresses)) : null,
        shared.hlp ? this.copies.get<PerpAccount[]>(copyKey('accounts'), ACCOUNTS_CADENCE, HLP_COPY_TTL_S, () => readAccounts(this.deps.upstream, [HLP_ADDRESS, ...addresses])) : null,
      ]);
      const earn = inner && accounts ? await this.copies.get<LentByAddress>(copyKey('earn'), EARN_CADENCE, HLP_COPY_TTL_S, () => readEarn(this.deps.upstream, mayLend(inner.data, accounts.data))) : null;
      return buildHlp({ ...this.inputs(shared), hlpLedger, inner, accounts, earn }, allPositions);
    });
  }

  public async userVaults(query: UserVaultsQuery): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const shared = await this.common();
    const inputs = this.inputs(shared);
    // The panels do not depend on the query: one computation per renewal of the directory.
    if (!this.panels || this.panels.of !== shared.directory) this.panels = { of: shared.directory, built: buildUserPanels(inputs) };
    const answer = buildUserVaults(inputs, this.panels.built, query);
    return hasData(answer) ? serializeFigures('vaults-user', answer) : null;
  }

  public async vault(address: string): Promise<VaultOutcome> {
    if (!this.deps.enabled()) return { kind: 'unavailable' };
    const { directory, hlp } = await this.common();
    if (address === HLP_ADDRESS) return { kind: 'ok', answer: serializeFigures('vaults-vault', { kind: 'hlp', address, parent: HLP_ADDRESS }) };
    if (directory?.inner.has(address) || hlp?.data.inner.includes(address)) return { kind: 'ok', answer: serializeFigures('vaults-vault', { kind: 'inner', address, parent: HLP_ADDRESS }) };
    if (!directory) return { kind: 'unavailable' };
    // Only an address of the list is ever read: an address made up costs nothing.
    const row = directory.byAddress.get(address);
    if (!row) return { kind: 'unknown' };
    const { upstream } = this.deps;
    const keys = { detail: vaultKey('detail', address), account: vaultKey('account', address), ledger: vaultKey('ledger', address) };
    const [detail, account] = await Promise.all([
      this.copies.get<VaultReading>(keys.detail, VISIT_DETAIL_CADENCE, VISIT_COPY_TTL_S, async () => {
        const reading = await visitDetails(upstream, this.budget, address);
        await this.keepReading(address, reading);
        return reading;
      }),
      this.copies.get<PerpAccount>(keys.account, VISIT_ACCOUNT_CADENCE, VISIT_COPY_TTL_S, () => visitAccount(upstream, this.budget, address)),
    ]);
    // After the details, so that a first ledger reaches the last point of the value series.
    const since = row.closed ? 0 : ledgerStart(this.deps.now());
    const ledger = await this.copies.get<LedgerCopy>(keys.ledger, VISIT_LEDGER_CADENCE, VISIT_COPY_TTL_S, (previous) => visitLedger(upstream, this.budget, address, previous?.data ?? null, since));
    const queued = { detail: this.copies.refused(keys.detail), account: this.copies.refused(keys.account), ledger: this.copies.refused(keys.ledger) };
    return { kind: 'ok', answer: serializeFigures('vaults-vault', buildVault(row, directory, { detail, account, ledger, queued }, this.deps.now())) };
  }

  /** What the loop needs to choose its next vault. */
  public async directory(): Promise<Directory | null> {
    return (await this.common()).directory;
  }

  /** The directory and HLP as the pages show them, from the copies held: no upstream read (the daily record). */
  public totals(): Promise<Shared> {
    return this.common();
  }

  /** Stores the reading of one vault for its page and for the lists (the loop). */
  public async store(reading: VaultReading): Promise<void> {
    const readAt = this.deps.now();
    await this.deps.storage.save(vaultKey('detail', reading.address), JSON.stringify({ readAt, data: reading } satisfies Copy<VaultReading>), VISIT_COPY_TTL_S);
    await this.keepReading(reading.address, reading);
  }

  /** The lists take the value and the gain of a vault just read, so its page and the lists agree at the next answer. */
  private async keepReading(address: string, reading: VaultReading): Promise<void> {
    try {
      await this.deps.readings.put(address, summaryOf(reading, this.deps.now()));
      this.shared = null;
    } catch (error) {
      logDeduplicator.warn('Vaults section: a reading could not be kept', { error: errorText(error) });
    }
  }

  private inputs(shared: Shared): VaultsInputs {
    return { now: this.deps.now(), directory: shared.directory, hlp: shared.hlp, hlpLedger: null, inner: null, accounts: null, earn: null };
  }

  private hlpLedger(): Promise<Copy<LedgerCopy> | null> {
    return this.copies.get<LedgerCopy>(copyKey('hlpLedger'), HLP_LEDGER_CADENCE, HLP_COPY_TTL_S, (previous) => readHlpLedger(this.deps.upstream, previous?.data ?? null, this.deps.now()));
  }

  /** One answer per page and per 10 seconds. */
  private async page(name: string, build: () => Promise<object>): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const held = this.held.get(name);
    if (held && this.deps.now() < held.until) return held.answer;
    const answer = await build();
    if (!hasData(answer)) return null;
    const serialized = serializeFigures(`vaults-${name}`, answer);
    this.held.set(name, { until: this.deps.now() + PAGE_MEMO_MS, answer: serialized });
    return serialized;
  }

  /** The directory and HLP, built once per 10 seconds for every page. */
  private common(): Promise<Shared> {
    const now = this.deps.now();
    if (this.shared && now < this.shared.until) return this.shared.value;
    const value = this.load(now);
    this.shared = { until: now + PAGE_MEMO_MS, value };
    return value;
  }

  private async load(now: number): Promise<Shared> {
    const [list, hlp, readings] = await Promise.all([this.loadList(), this.loadHlp(), this.loadReadings(now)]);
    return { directory: list && buildDirectory(list, readings, now), hlp };
  }

  /** The digest is 1.6 MB: it is loaded again only when its hash changed. */
  private async loadList(): Promise<Copy<ListCopy> | null> {
    try {
      const rawMeta = await this.deps.storage.load(VAULTS_DIGEST_META_KEY);
      if (!rawMeta) return null;
      const meta = JSON.parse(rawMeta) as VaultsDigestMeta;
      if (this.list?.hash !== meta.hash) {
        const raw = await this.deps.storage.load(VAULTS_DIGEST_KEY);
        if (!raw) return null;
        this.list = { hash: meta.hash, digest: JSON.parse(raw) as VaultsDigest };
      }
      return { readAt: meta.readAt, data: { ...this.list.digest, fileAt: meta.fileAt } };
    } catch (error) {
      logDeduplicator.warn('Vaults section: the list could not be loaded', { error: errorText(error) });
      return null;
    }
  }

  private async loadHlp(): Promise<Copy<VaultReading> | null> {
    try {
      const copy = parsedCopy<unknown>(await this.deps.storage.load(HLP_DETAILS_KEY));
      const reading = copy && readVaultDetails(copy.data);
      return reading ? { readAt: copy.readAt, data: reading } : null;
    } catch (error) {
      logDeduplicator.warn('Vaults section: HLP could not be loaded', { error: errorText(error) });
      return null;
    }
  }

  private async loadReadings(now: number): Promise<Map<string, VaultSummary>> {
    try {
      this.lastReadings = await this.deps.readings.all();
    } catch (error) {
      logDeduplicator.warn('Vaults section: the readings could not be loaded', { error: errorText(error) });
    }
    return new Map([...this.lastReadings].filter(([, summary]) => isKept(summary, now)));
  }
}
