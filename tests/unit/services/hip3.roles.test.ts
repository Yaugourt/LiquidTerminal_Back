/**
 * Who holds which role on which DEX. Addresses are compared whatever their case; the one returned is the first
 * spelling met. The recorded `perpDexs` of 2026-12-07 is the data, plus small registries for the edges.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import type { Hip3CapsPiece } from '../../../src/contracts/hip3/registry';
import { capsBlock } from '../../../src/services/hip3/hip3.reference';
import { deployerAddresses, indexRoles, rolesOfDex, rolesPart, sharedAddresses } from '../../../src/services/hip3/hip3.roles';
import { capsCopyWithRoles } from '../../fixtures/hip3/registry-inputs';

const NOW = Date.UTC(2026, 11, 7, 3, 35, 0);

const entry = (o: Partial<Hip3CapsPiece['dexes'][string]> = {}): Hip3CapsPiece['dexes'][string] => ({
  fullName: 'X',
  deployer: null,
  oracleUpdater: null,
  feeRecipient: null,
  subDeployers: [],
  fundingMultipliers: {},
  fundingInterestRates: {},
  fundingClamps: {},
  marketsWithCap: 0,
  ...o,
});

describe('shared addresses', () => {
  it('compares addresses in lower case and returns the first spelling met', () => {
    const piece: Hip3CapsPiece = {
      dexes: {
        aaa: entry({ deployer: '0xABCDEF0000000000000000000000000000000001' }),
        bbb: entry({ feeRecipient: '0xabcdef0000000000000000000000000000000001' }),
        ccc: entry({ deployer: '0x0000000000000000000000000000000000000002' }),
      },
    };
    const shared = sharedAddresses(indexRoles(piece));
    expect(shared.distinct).toBe(2);
    expect(shared.rows).toEqual([
      {
        address: '0xABCDEF0000000000000000000000000000000001',
        dexes: ['aaa', 'bbb'],
        roles: [
          { dex: 'aaa', role: 'deployer', permissions: [] },
          { dex: 'bbb', role: 'feeRecipient', permissions: [] },
        ],
      },
    ]);
  });

  it('does not call an address shared because it holds two roles on one DEX (para: its deployer is its oracle updater)', () => {
    const address = '0x8888888c43cbb7e1c4132542e46831bffd866ed3';
    const piece: Hip3CapsPiece = { dexes: { para: entry({ deployer: address, oracleUpdater: address }) } };
    const index = indexRoles(piece);
    expect(index.byAddress.get(address)?.roles.map((role) => role.role)).toEqual(['deployer', 'oracleUpdater']);
    expect(sharedAddresses(index).rows).toEqual([]);
    expect(rolesOfDex(piece, index, 'para')?.deployer).toEqual({ address, alsoOn: [] });
  });

  it('groups the permissions of a sub-deployer per DEX, without repeating one', () => {
    const address = '0x00000000000000000000000000000000000000aa';
    const piece: Hip3CapsPiece = {
      dexes: {
        one: entry({ subDeployers: [{ permission: 'setOracle', addresses: [address] }, { permission: 'haltTrading', addresses: [address.toUpperCase().replace('0X', '0x')] }, { permission: 'setOracle', addresses: [address] }] }),
        two: entry({ subDeployers: [{ permission: 'haltTrading', addresses: [address] }] }),
      },
    };
    const roles = rolesOfDex(piece, indexRoles(piece), 'one');
    expect(roles?.subDeployers).toEqual([{ address, permissions: ['setOracle', 'haltTrading'], alsoOn: ['two'] }]);
  });

  it('reads the recorded registry: 44 addresses, six of them on two DEX, nine deployers for ten DEX', () => {
    const caps = capsBlock(capsCopyWithRoles(NOW - 60_000), NOW).data!;
    const index = indexRoles(caps);
    expect(sharedAddresses(index).distinct).toBe(44);
    expect(sharedAddresses(index).rows).toHaveLength(6);
    const deployers = deployerAddresses(caps);
    expect(deployers).toHaveLength(9);
    expect(deployers.find((deployer) => deployer.dexes.includes('km'))?.dexes).toEqual(['km', 'mkts']);
    expect(rolesOfDex(caps, index, 'km')?.deployer?.alsoOn).toEqual(['mkts']);
    expect(rolesOfDex(caps, index, 'xyz')?.deployer?.alsoOn).toEqual([]);
    expect(rolesOfDex(caps, index, 'nope')).toBeNull();
  });
});

describe('the roles as an input', () => {
  it('is the caps piece as it stands when the roles were read', () => {
    const block = capsBlock(capsCopyWithRoles(NOW - 60_000), NOW);
    expect(rolesPart(block)).toMatchObject({ status: 'ok', readAt: NOW - 60_000 });
  });

  it('is unavailable when the copy predates the roles: a null role there would say nobody holds it', () => {
    const copy = capsCopyWithRoles(NOW - 60_000);
    for (const dex of Object.values(copy.dexes)) delete dex.deployer;
    const block = capsBlock(copy, NOW);
    expect(block.status).toBe('partial');
    expect(rolesPart(block)).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.ROLES_NOT_READ] });
  });

  it('is unavailable with no caps copy at all', () => {
    expect(rolesPart(capsBlock(null, NOW)).status).toBe('unavailable');
  });
});
