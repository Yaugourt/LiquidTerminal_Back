/** Which token a name asked of the holders service opens. Fake Redis, no list downloaded. */
const mockRedis = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: { get: async (key: string) => mockRedis.get(key) ?? null, set: async () => undefined },
}));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** The spot list as the poller writes it, the most traded first: the name the site shows, the on-chain name. */
function listed(rows: Array<[display: string, onChain: string]>): void {
  mockRedis.clear();
  mockRedis.set('spot:markets', JSON.stringify(rows.map(([name], i) => ({ name, tokenId: `0x${i}` }))));
  mockRedis.set('spot:raw_data', JSON.stringify([{ tokens: rows.map(([, name], i) => ({ name, tokenId: `0x${i}` })) }, []]));
}

async function opens(...asked: string[]): Promise<Array<string | null>> {
  jest.resetModules();
  const { TokenHoldersService } = require('../../../src/services/spot/tokenHolders.service') as typeof import('../../../src/services/spot/tokenHolders.service');
  const service = TokenHoldersService.getInstance() as unknown as { resolveToken(name: string): Promise<string | null> };
  const answers = [];
  for (const name of asked) answers.push(await service.resolveToken(name));
  return answers;
}

describe('the name of a holders request', () => {
  it.each([
    ['the displayed token traded most', [['PUMP', 'UPUMP'], ['PUMP', 'PUMP']]],
    ['the named token traded most', [['PUMP', 'PUMP'], ['PUMP', 'UPUMP']]],
  ] as Array<[string, Array<[string, string]>]>)('opens the token called so before the one displayed so, %s', async (_case, rows) => {
    listed(rows);
    expect(await opens('PUMP', 'pump', 'UPUMP', 'upump')).toEqual(['PUMP', 'PUMP', 'UPUMP', 'UPUMP']);
  });

  it('opens a token by its displayed name when none is called so', async () => {
    listed([
      ['BTC', 'UBTC'],
      ['USDT_USDC', 'USDT0'],
      ['PUMP', 'UPUMP'],
    ]);
    expect(await opens('BTC', 'btc', 'UBTC', 'usdt_usdc', 'PUMP', 'NOPE')).toEqual(['UBTC', 'UBTC', 'UBTC', 'USDT0', 'UPUMP', null]);
  });

  it('keeps the case that was asked when two tokens differ by it alone', async () => {
    listed([
      ['Abc', 'Abc'],
      ['ABC', 'ABC'],
    ]);
    expect(await opens('Abc', 'ABC')).toEqual(['Abc', 'ABC']);
  });
});
