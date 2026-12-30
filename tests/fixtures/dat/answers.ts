import { DAT_SPOT_AT_KEY, DAT_SPOT_KEY } from '../../../src/constants/dat';
import { hypeCopyKey } from '../../../src/constants/hype';
import { DatService } from '../../../src/services/dat/dat.service';
import { recorded } from '../hype/answers';

/* The recorded answers of `GET /dat/overview`: the real table and service, on one recorded reading of the HYPE/USDC
   context and the daily candles the HYPE section read four seconds later. */

/** When the spot context below was read. */
export const READ_AT = Date.parse('2026-12-22T10:18:01.843Z');
export const NOW = READ_AT + 20_000;
export const SPOT_COPY = JSON.stringify([
  { universe: [] },
  [{ coin: '@107', markPx: '65.622', circulatingSupply: '300464433.6042549', totalSupply: '998530888.3572538' }],
]);
export const CANDLES_KEY = hypeCopyKey('candles');
export const CANDLES_COPY = JSON.stringify(recorded().candles);
export const spotStore = (): Map<string, string> => new Map([[DAT_SPOT_KEY, SPOT_COPY], [DAT_SPOT_AT_KEY, String(READ_AT)], [CANDLES_KEY, CANDLES_COPY]]);

/** The copy as it stands in the store: the recorded answers renew nothing. */
export const candlesOf = (store: Map<string, string>) => async (): Promise<unknown> => JSON.parse(store.get(CANDLES_KEY) ?? 'null') as unknown;
const answerOf = async (store: Map<string, string>, now: number): Promise<string> => (await new DatService(async (key) => store.get(key) ?? null, () => now, candlesOf(store)).overview()).json;

export const FIXTURES: { file: string; what: string; make: () => Promise<string> }[] = [
  { file: 'overview.ok.json', what: 'the table, one recorded market reading, 20 seconds old, and the daily closes to 21 Dec', make: () => answerOf(spotStore(), NOW) },
  { file: 'overview.stale.json', what: 'the same readings, two days old: an old price, and closes that stop three days back', make: () => answerOf(spotStore(), READ_AT + 2 * 86_400_000) },
  { file: 'overview.unavailable.json', what: 'no market reading and no candles: the price, the supplies, what needs them and the closes are null', make: () => answerOf(new Map(), NOW) },
];
export const OFF = { success: false, error: 'The DAT page is switched off', code: 'DAT_DISABLED' };
export const index = (): object => ({
  route: '/dat/overview',
  now: NOW,
  files: [...FIXTURES.map(({ file, what }) => ({ file, httpStatus: 200, what })), { file: 'off.503.json', httpStatus: 503, what: 'DAT_ENABLED=false' }],
});
