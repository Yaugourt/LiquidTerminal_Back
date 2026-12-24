import type { EvmBlock, EvmLog, HyperEvmClient } from '../../clients/hyperevm/hyperevm.client';
import { MINT_ROWS_SHOWN, MINT_WINDOW_BLOCKS, USDC_CONTRACT, USDC_DECIMALS } from '../../constants/stable';
import type { Mints } from '../../contracts/stable/supply';
import { sumOf, usd } from './stable.numbers';
import { units } from './stable.supply';

/* USDC minted and burned on HyperEVM over the last blocks: Mint(minter, to, amount) and Burn(burner, amount) of its contract. */

export const MINT_TOPIC = '0xab8530f87dc9b59234c4623bf917212bb2536d647574c8e7e5da92c2ede0c9f8';
export const BURN_TOPIC = '0xcc16f5dbb4873280815c1ee09dbd06736cffcc184412cf7a71a0fdb75d397ca5';

function side(rows: { address: string; amount: number }[]): Mints['minted'] {
  const byAddress = new Map<string, { usd: number; count: number }>();
  for (const { address, amount } of rows) {
    const held = byAddress.get(address) ?? { usd: 0, count: 0 };
    byAddress.set(address, { usd: held.usd + amount, count: held.count + 1 });
  }
  const sorted = [...byAddress].map(([address, held]) => ({ address, ...held })).sort((a, b) => b.usd - a.usd);
  const rest = sorted.slice(MINT_ROWS_SHOWN);
  return {
    usd: usd(sumOf(rows, (row) => row.amount)),
    count: rows.length,
    largestUsd: usd(Math.max(0, ...rows.map((row) => row.amount))),
    addresses: sorted.length,
    top: sorted.slice(0, MINT_ROWS_SHOWN).map((row) => ({ ...row, usd: usd(row.usd) })),
    rest: { addresses: rest.length, usd: usd(sumOf(rest, (row) => row.usd)), count: sumOf(rest, (row) => row.count) },
  };
}

export function foldMints(logs: readonly EvmLog[], first: EvmBlock, last: EvmBlock): Mints {
  const rows = (topic: string, position: number) =>
    logs.filter(({ topics }) => topics[0] === topic).map(({ topics, data }) => ({ address: `0x${topics[position].slice(-40).toLowerCase()}`, amount: units(BigInt(data), USDC_DECIMALS) }));
  return {
    blocks: { from: first.number, to: last.number, count: last.number - first.number + 1 },
    from: first.at,
    to: last.at,
    minted: side(rows(MINT_TOPIC, 2)),
    burned: side(rows(BURN_TOPIC, 1)),
  };
}

/** Three calls to the node. */
export async function readMints(evm: Pick<HyperEvmClient, 'block' | 'logs'>): Promise<Mints> {
  const last = await evm.block('latest');
  const first = await evm.block(last.number - MINT_WINDOW_BLOCKS + 1);
  return foldMints(await evm.logs(USDC_CONTRACT, [MINT_TOPIC, BURN_TOPIC], first.number, last.number), first, last);
}
