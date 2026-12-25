import { EVM_CALLS_PER_MINUTE } from '../../constants/stable';

/**
 * Reads of the public HyperEVM node, raw JSON-RPC (the back has no EVM library), for the Stablecoins section.
 *
 * - Always the LATEST block. The node takes an older block number in `eth_call` and answers with the current state, without
 *   an error (checked on 2026-12-22: blocks 30,000,000 and 53,000,000 gave the same balance): never ask it for the past.
 * - Several contract reads go in one Multicall3 `eth_call`, so they are of one block, with its number and its time.
 * - `EVM_CALLS_PER_MINUTE` calls a minute at most, and none for a minute after the node said "rate limited".
 */

const TIMEOUT_MS = 10_000;
const MINUTE_MS = 60_000;
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const SEL_AGGREGATE3 = '0x82ad56cb'; // aggregate3((address,bool,bytes)[])
const SEL_BLOCK_NUMBER = '0x42cbb15c'; // getBlockNumber()
const SEL_BLOCK_TIMESTAMP = '0x0f28c97d'; // getCurrentBlockTimestamp()
const SEL_BALANCE_OF = '0x70a08231'; // balanceOf(address)
const SEL_TOTAL_SUPPLY = '0x18160ddd'; // totalSupply()
const RATE_LIMITED = -32005;

/** The section's own call budget is spent, or the node asked to wait: nothing was sent. */
export class EvmBudgetError extends Error {
  constructor() {
    super('No HyperEVM call to spare');
    this.name = 'EvmBudgetError';
  }
}

export interface ContractCall {
  target: string;
  data: string;
}
const word = (value: bigint | number): string => value.toString(16).padStart(64, '0');
const addressWord = (address: string): string => address.slice(2).toLowerCase().padStart(64, '0');
export const balanceOf = (token: string, account: string): ContractCall => ({ target: token, data: SEL_BALANCE_OF + addressWord(account) });
export const totalSupply = (token: string): ContractCall => ({ target: token, data: SEL_TOTAL_SUPPLY });

/** `aggregate3` of the calls, none allowed to fail. */
export function encodeAggregate(calls: readonly ContractCall[]): string {
  const tuples = calls.map(({ target, data }) => {
    const bytes = data.slice(2);
    const padded = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
    return addressWord(target) + word(0) + word(96) + word(bytes.length / 2) + padded;
  });
  let offset = calls.length * 32;
  const offsets = tuples.map((tuple) => {
    const at = offset;
    offset += tuple.length / 2;
    return word(at);
  });
  return SEL_AGGREGATE3 + word(32) + word(calls.length) + offsets.join('') + tuples.join('');
}

/** The 32-byte result of each call; throws on anything else, so that a broken answer is never stored. */
export function decodeAggregate(answer: string, expected: number): bigint[] {
  const at = (index: number): bigint => {
    const text = answer.slice(2 + index * 64, 2 + (index + 1) * 64);
    if (!/^[0-9a-f]{64}$/i.test(text)) throw new Error('Multicall: the answer is cut');
    return BigInt(`0x${text}`);
  };
  const position = (value: bigint): number => {
    const bytes = Number(value);
    if (!Number.isSafeInteger(bytes) || bytes % 32 !== 0) throw new Error('Multicall: unexpected offset');
    return bytes / 32;
  };
  const array = position(at(0));
  if (at(array) !== BigInt(expected)) throw new Error('Multicall: unexpected number of results');
  const body = array + 1;
  return Array.from({ length: expected }, (_, i) => {
    const result = body + position(at(body + i));
    const bytes = result + position(at(result + 1));
    if (at(result) !== 1n || at(bytes) !== 32n) throw new Error('Multicall: a call failed');
    return at(bytes + 1);
  });
}

export interface EvmBlock {
  number: number;
  /** Epoch ms. */
  at: number;
}
export interface EvmLog {
  topics: string[];
  data: string;
}

export class HyperEvmClient {
  private static instance: HyperEvmClient;
  private sent: number[] = [];
  private waitUntil = 0;

  constructor(
    private readonly url = process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm',
    private readonly now: () => number = Date.now,
    private readonly perMinute = EVM_CALLS_PER_MINUTE
  ) {}

  public static getInstance(): HyperEvmClient {
    if (!HyperEvmClient.instance) HyperEvmClient.instance = new HyperEvmClient();
    return HyperEvmClient.instance;
  }

  /** The results of the calls, all of one block. */
  public async readContracts(calls: readonly ContractCall[]): Promise<{ block: EvmBlock; values: bigint[] }> {
    const all = [{ target: MULTICALL3, data: SEL_BLOCK_NUMBER }, { target: MULTICALL3, data: SEL_BLOCK_TIMESTAMP }, ...calls];
    const answer = await this.call('eth_call', [{ to: MULTICALL3, data: encodeAggregate(all) }, 'latest']);
    if (typeof answer !== 'string') throw new Error('eth_call: unexpected answer');
    const [number, seconds, ...values] = decodeAggregate(answer, all.length);
    return { block: { number: Number(number), at: Number(seconds) * 1000 }, values };
  }

  public async block(which: number | 'latest'): Promise<EvmBlock> {
    const answer = (await this.call('eth_getBlockByNumber', [which === 'latest' ? which : `0x${which.toString(16)}`, false])) as { number?: string; timestamp?: string } | null;
    const block = { number: Number(answer?.number), at: Number(answer?.timestamp) * 1000 };
    if (!answer || !Number.isSafeInteger(block.number) || !Number.isSafeInteger(block.at) || (which !== 'latest' && block.number !== which)) throw new Error('eth_getBlockByNumber: unexpected answer');
    return block;
  }

  /** Logs of one contract whose first topic is one of `topics`. The node answers 1,000 blocks at most, recent ones only. */
  public async logs(address: string, topics: readonly string[], fromBlock: number, toBlock: number): Promise<EvmLog[]> {
    const answer = await this.call('eth_getLogs', [{ address, topics: [topics], fromBlock: `0x${fromBlock.toString(16)}`, toBlock: `0x${toBlock.toString(16)}` }]);
    if (!Array.isArray(answer)) throw new Error('eth_getLogs: unexpected answer');
    return answer as EvmLog[];
  }

  private async call(method: string, params: unknown[]): Promise<unknown> {
    const now = this.now();
    this.sent = this.sent.filter((at) => now - at < MINUTE_MS);
    if (now < this.waitUntil || this.sent.length >= this.perMinute) throw new EvmBudgetError();
    this.sent.push(now);
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const limited = response.status === 429;
    const body = limited ? null : ((await response.json()) as { result?: unknown; error?: { code?: number; message?: string } });
    if (limited || body?.error?.code === RATE_LIMITED) {
      this.waitUntil = this.now() + MINUTE_MS;
      throw new Error(`${method}: the node asks to wait`);
    }
    if (!body || body.error || body.result === undefined) throw new Error(`${method}: ${body?.error?.message ?? `HTTP ${response.status}`}`);
    return body.result;
  }
}
