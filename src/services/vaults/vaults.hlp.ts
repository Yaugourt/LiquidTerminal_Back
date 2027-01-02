import { ACCOUNTS_CADENCE, EARN_CADENCE, HLP_ADDRESS, INNER_CADENCE, LOCKUP_DAYS, POSITIONS_SHOWN } from '../../constants/vaults';
import type { HlpBook, HlpComposition, VaultsHlp } from '../../contracts/vaults/hlp';
import { VAULTS_REASON } from '../../contracts/vaults/status';
import type { PerpAccount } from './vaults.accounts';
import { makeBlock, pageOf, partOf } from './vaults.blocks';
import { hlpHistory, hlpLedgerPart, hlpPart, ledgerWindows, type InnerVault, type LentByAddress, type VaultsInputs } from './vaults.inputs';
import { shareOf, sumOf, usd } from './vaults.numbers';
import { bookOf, depositorsOf } from './vaults.panels';
import { valueOf } from './vaults.reading';

function composition(value: number, ownGain30d: number | null, inner: readonly InnerVault[], accounts: readonly PerpAccount[] | null, lent: LentByAddress | null): HlpComposition {
  const accountOf = (address: string): number | null => accounts?.find((account) => account.address === address)?.value ?? null;
  const lentBy = (address: string): number | null => (lent ? (lent[address] ?? 0) : null);
  const earnUsd = lent && usd(sumOf(inner, (vault) => lent[vault.address] ?? 0));
  const otherUsd = lent && usd(sumOf(inner.filter((vault) => !lent[vault.address]), (vault) => vault.value));
  const rows: HlpComposition['rows'] = [...inner]
    .sort((a, b) => b.value - a.value)
    .map((vault) => ({
      kind: 'inner',
      address: vault.address,
      name: vault.name,
      valueUsd: vault.value,
      shareOfHlp: shareOf(vault.value, value),
      earnUsd: lentBy(vault.address),
      perpAccountUsd: accountOf(vault.address),
      gain30dUsd: vault.gain30d,
      gainSinceCreationUsd: vault.gainAll,
      gainReason: vault.gain30d === null || vault.gainAll === null ? VAULTS_REASON.NO_SERIES : null,
    }));
  const own = accountOf(HLP_ADDRESS);
  if (own !== null) {
    rows.push({ kind: 'own', address: HLP_ADDRESS, name: 'HLP, own account', valueUsd: own, shareOfHlp: shareOf(own, value), earnUsd: 0, perpAccountUsd: own, gain30dUsd: ownGain30d, gainSinceCreationUsd: null, gainReason: VAULTS_REASON.PARENT_ACCOUNT });
  }
  return {
    valueUsd: value,
    earnUsd,
    earnShare: earnUsd === null ? null : shareOf(earnUsd, value),
    otherInnerUsd: otherUsd,
    otherInnerShare: otherUsd === null ? null : shareOf(otherUsd, value),
    rows,
  };
}

function hlpBook(accounts: readonly PerpAccount[], shown: number): HlpBook {
  const nets = new Map<string, { net: number; sides: Set<string> }>();
  for (const { market, side, valueUsd } of accounts.flatMap((account) => account.positions)) {
    const seen = nets.get(market) ?? { net: 0, sides: new Set<string>() };
    seen.net += side === 'long' ? valueUsd : -valueUsd;
    seen.sides.add(side);
    nets.set(market, seen);
  }
  const markets = [...nets.values()];
  return {
    ...bookOf(accounts, shown),
    accounts: accounts.length,
    markets: markets.length,
    netLongUsd: usd(sumOf(markets, ({ net }) => Math.max(0, net))),
    netShortUsd: usd(sumOf(markets, ({ net }) => Math.max(0, -net))),
    marketsBothWays: markets.filter(({ sides }) => sides.size > 1).length,
  };
}

export function buildHlp(inputs: VaultsInputs, allPositions = false): VaultsHlp {
  const { now } = inputs;
  const hlp = hlpPart(inputs);
  const ledger = hlpLedgerPart(inputs);
  const accounts = partOf(inputs.accounts, ACCOUNTS_CADENCE, now, VAULTS_REASON.ACCOUNTS_NO_DATA);
  const cut = (flag: (reason: string) => void): void => {
    if (inputs.hlpLedger?.data.cut) flag(VAULTS_REASON.LEDGER_CUT);
  };
  const history = inputs.hlp && hlpHistory(inputs.hlp, inputs.hlpLedger);
  const blocks = {
    glance: makeBlock([hlp], [ledger], (flag) => {
      cut(flag);
      return {
        address: HLP_ADDRESS,
        valueUsd: history!.valueUsd,
        depositsOpen: inputs.hlp!.data.depositsOpen,
        lockupDays: LOCKUP_DAYS.hlp,
        innerVaults: inputs.hlp!.data.inner.length,
        netFlow30dUsd: history!.windows.month?.netFlowUsd ?? null,
        return30d: history!.windows.month?.return ?? null,
      };
    }),
    history: makeBlock([hlp], [ledger], (flag) => {
      cut(flag);
      return history;
    }),
    composition: makeBlock([hlp, partOf(inputs.inner, INNER_CADENCE, now, VAULTS_REASON.INNER_NO_DATA)], [accounts, partOf(inputs.earn, EARN_CADENCE, now, VAULTS_REASON.EARN_NO_DATA)], () =>
      composition(valueOf(inputs.hlp!.data), inputs.hlp!.data.perpGain30d ?? null, inputs.inner!.data, inputs.accounts?.data ?? null, inputs.earn?.data ?? null)
    ),
    positions: makeBlock([accounts], [], () => hlpBook(inputs.accounts!.data, allPositions ? Number.POSITIVE_INFINITY : POSITIONS_SHOWN)),
    flows: makeBlock([hlp, ledger], [], (flag) => {
      cut(flag);
      return ledgerWindows(inputs.hlpLedger!, inputs.hlp!.data);
    }),
    depositors: makeBlock([hlp], [], () => depositorsOf(inputs.hlp!.data, inputs.hlp!.readAt)),
  };
  return { page: pageOf(blocks, null), ...blocks };
}
