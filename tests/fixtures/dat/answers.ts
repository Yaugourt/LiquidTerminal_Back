import { DAT_SPOT_AT_KEY, DAT_SPOT_KEY } from '../../../src/constants/dat';
import { DatService } from '../../../src/services/dat/dat.service';

/* The recorded answers of `GET /dat/overview`: the real table and service, on one recorded reading of the HYPE/USDC context. */

/** When the spot context below was read. */
export const READ_AT = Date.parse('2026-12-22T10:18:01.843Z');
export const NOW = READ_AT + 20_000;
export const SPOT_COPY = JSON.stringify([
  { universe: [] },
  [{ coin: '@107', markPx: '65.622', circulatingSupply: '300464433.6042549', totalSupply: '998530888.3572538' }],
]);
export const spotStore = (): Map<string, string> => new Map([[DAT_SPOT_KEY, SPOT_COPY], [DAT_SPOT_AT_KEY, String(READ_AT)]]);

const answerOf = async (store: Map<string, string>, now: number): Promise<string> => (await new DatService(async (key) => store.get(key) ?? null, () => now).overview()).json;

export const FIXTURES: { file: string; what: string; make: () => Promise<string> }[] = [
  { file: 'overview.ok.json', what: 'the table and one recorded market reading, 20 seconds old', make: () => answerOf(spotStore(), NOW) },
  { file: 'overview.stale.json', what: 'the same market reading, two hours old', make: () => answerOf(spotStore(), READ_AT + 7_200_000) },
  { file: 'overview.unavailable.json', what: 'no market reading: the price, the supplies and what needs them are null', make: () => answerOf(new Map(), NOW) },
];
export const OFF = { success: false, error: 'The DAT page is switched off', code: 'DAT_DISABLED' };
export const index = (): object => ({
  route: '/dat/overview',
  now: NOW,
  files: [...FIXTURES.map(({ file, what }) => ({ file, httpStatus: 200, what })), { file: 'off.503.json', httpStatus: 503, what: 'DAT_ENABLED=false' }],
});
