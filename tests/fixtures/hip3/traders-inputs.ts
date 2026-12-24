import type { Hip3TradersView } from '../../../src/contracts/hip3/traders';
import { tradersViewOf } from '../../../src/services/hip3/hip3.traders';
import hyna from './traders-hyna-2026-12-07.json';
import mkts from './traders-mkts-2026-12-08.json';
import xyz from './traders-xyz-2026-12-08.json';

/**
 * The provider's per-DEX ranking as it answered. `MEASURED_XYZ` and `MEASURED_MKTS` are REAL readings of
 * `GET /hip3/leaderboard?dex_id=<dex>&limit=10` made on 2026-12-08 at 13:15 UTC (HTTP 200, a bare JSON array of 10 rows,
 * 3 credits each by the `X-Credit-Cost` header). `RECORDED_HYNA` is the earlier recording of 2026-12-07 03:34 UTC through
 * our passthrough route, so it carries that route's `{ success, data }` wrapper; hyna is a halted DEX. Nothing in these
 * files was edited.
 */
export const MEASURED_XYZ: unknown = xyz;
export const MEASURED_MKTS: unknown = mkts;
export const RECORDED_HYNA: unknown = hyna;

/** The moment the two measured answers were read, epoch ms. */
export const MEASURED_AT = Date.UTC(2026, 11, 8, 13, 15, 41);

/** The view the scheduler keeps for a DEX, through the real mapping. */
export const measuredView = (dex: 'xyz' | 'mkts' | 'hyna'): Hip3TradersView => tradersViewOf(dex, { xyz: MEASURED_XYZ, mkts: MEASURED_MKTS, hyna: RECORDED_HYNA }[dex]);

/** The copy of a view as the scheduler's Redis key holds it (`{ at, value }`), for a fake store. */
export const storedTradersView = (view: Hip3TradersView, at: number): string => JSON.stringify({ at, value: view });
