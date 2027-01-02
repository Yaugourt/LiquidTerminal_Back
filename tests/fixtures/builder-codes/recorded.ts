/**
 * The recorded readings of the data indexer the Builder codes tests run on. Everything here is the data source's real
 * answer on 2026-12-18, read between 19:10 and 19:16 UTC; nothing is invented. The rows are the source's rows as it sent
 * them (its own order, its own codes), except that each code of the default withheld list is replaced, the same way in
 * every file, by a neutral placeholder (`WITHHELD01` to `WITHHELD09`): the repo never spells those codes.
 *
 * - `stats-all-timeframes-2026-12-18.json`: the totals of the four windows.
 * - `top-24h-{builder_fees,volume,users}-10-2026-12-18.json`: the ten largest of the last 24 hours, each ranking sorted by
 *   the source itself (`sort=builder_fees`, `volume`, `users`).
 * - `top-30d-{volume,builder_fees}-100-2026-12-18.json`: the hundred largest of the last 30 days by volume and by builder fees.
 */
import { parseStatsAll, parseTop, type Stamped, type StatsAll, type TopRow } from '../../../src/services/builder-codes/builder-codes.inputs';
import statsRaw from './stats-all-timeframes-2026-12-18.json';
import fees24Raw from './top-24h-builder_fees-10-2026-12-18.json';
import volume24Raw from './top-24h-volume-10-2026-12-18.json';
import users24Raw from './top-24h-users-10-2026-12-18.json';
import volume30Raw from './top-30d-volume-100-2026-12-18.json';
import fees30Raw from './top-30d-builder_fees-100-2026-12-18.json';

/** The clock of the recordings: the reads are dated with it, as a request that read them all together would. */
export const RECORDED_AT = Date.UTC(2026, 11, 18, 19, 16, 0);

export const RAW = { stats: statsRaw, fees24: fees24Raw, volume24: volume24Raw, users24: users24Raw, volume30: volume30Raw, fees30: fees30Raw };

export const stamped = <T>(value: T, readAt = RECORDED_AT): Stamped<T> => ({ value, readAt });
export const recordedStats = (readAt?: number): Stamped<StatsAll> => stamped(parseStatsAll(statsRaw), readAt);
export const recordedTop = (raw: unknown, readAt?: number): Stamped<TopRow[]> => stamped(parseTop(raw), readAt);

/*
 * The page of one builder, read on the evening of 2026-12-18: `builder-trusthl-30d-2026-12-18-evening.json` (the builder's
 * 30 day read; its market list is the first 12 of the 50 rows the source returned) and
 * `stats-all-timeframes-2026-12-18-evening.json` were read together at 20:41 UTC; the users
 * (`builder-trusthl-users-30d-10-2026-12-18-evening.json`, 10 rows) about four minutes before.
 */
import builderRaw from './builder-trusthl-30d-2026-12-18-evening.json';
import builderUsersRaw from './builder-trusthl-users-30d-10-2026-12-18-evening.json';
import statsEveningRaw from './stats-all-timeframes-2026-12-18-evening.json';
import { parseBuilderStats, parseBuilderUsers, type BuilderStats, type BuilderUser } from '../../../src/services/builder-codes/builder-codes.inputs';

export const EVENING_AT = Date.UTC(2026, 11, 18, 20, 41, 0);
export const EVENING_USERS_AT = Date.UTC(2026, 11, 18, 20, 37, 0);
export const RAW_BUILDER = { builder: builderRaw, users: builderUsersRaw, stats: statsEveningRaw };
export const recordedBuilder = (readAt = EVENING_AT): Stamped<BuilderStats> => stamped(parseBuilderStats(builderRaw), readAt);
export const recordedBuilderUsers = (readAt = EVENING_USERS_AT): Stamped<BuilderUser[]> => stamped(parseBuilderUsers(builderUsersRaw), readAt);
export const recordedStatsEvening = (readAt = EVENING_AT): Stamped<StatsAll> => stamped(parseStatsAll(statsEveningRaw), readAt);
