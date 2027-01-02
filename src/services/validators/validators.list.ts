import { LIST_EVERY_MS, LIST_KEY, LIST_RETRY_MS, LIST_SIZE } from '../../constants/validators';
import { RECORDED_LIST, RECORDED_LIST_AT } from '../../constants/validators-list';
import type { AddressList } from './validators.addresses';
import type { Copy } from './validators.blocks';
import type { Ranking } from './validators.inputs';
import type { Register } from './validators.register';
import { rankingAgrees } from './validators.stakers';
import type { CopyStorage } from './validators.stores';

export const recordedList: AddressList = { listedAt: RECORDED_LIST_AT, addresses: RECORDED_LIST };

/** The addresses read one by one: the largest stakers of the stored list, else the recorded one. */
export async function currentList(storage: CopyStorage): Promise<AddressList> {
  try {
    const list = JSON.parse((await storage.load(LIST_KEY)) ?? 'null') as AddressList | null;
    if (list && Number.isFinite(list.listedAt) && list.addresses.length > 0) return list;
  } catch {
    // A list that cannot be read is no list.
  }
  return recordedList;
}

/** Lists the largest stakers again once a day, from the list of all stakers when it adds up to the register. */
export class ListKeeper {
  private nextTry = 0;

  constructor(
    private readonly storage: CopyStorage,
    private readonly ranking: () => Promise<Copy<Ranking> | null>,
    private readonly now: () => number
  ) {}

  public async renew(list: AddressList, register: Register): Promise<AddressList> {
    const now = this.now();
    if (now - list.listedAt < LIST_EVERY_MS || now < this.nextTry) return list;
    this.nextTry = now + LIST_RETRY_MS;
    const ranking = await this.ranking();
    // A list older than ours, too short, or that is not the register's stake, changes nothing.
    if (!ranking || ranking.readAt <= list.listedAt || ranking.data.length < LIST_SIZE || !rankingAgrees(ranking.data, register)) return list;
    const renewed: AddressList = { listedAt: ranking.readAt, addresses: ranking.data.slice(0, LIST_SIZE).map(({ address }) => address) };
    await this.storage.save(LIST_KEY, JSON.stringify(renewed));
    return renewed;
  }
}
