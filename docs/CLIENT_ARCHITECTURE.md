# Client Architecture - Complete Guide

## Overview

This documentation explains the complete client architecture in the application, from API clients to routes, including services and middlewares.

## General Structure

```
src/
├── clients/           # External API clients
├── core/             # Base services and utilities
├── services/         # Business layer
├── routes/           # API entry points
├── middleware/       # Validation, auth, etc. middlewares
├── repositories/     # Data access
├── types/           # TypeScript types
└── schemas/         # Zod validation schemas
```

## 1. Client Layer (src/clients/)

### Client Structure

All clients inherit from `BaseApiService` and follow the Singleton pattern:

```typescript
// BaseApiService provides:
- fetchWithTimeout<T>() : timeout management
- withRetry() : retry mechanism
- post<T>() / get<T>() : HTTP methods
- handleError() : error handling
```

### Client Types

#### A. Hyperliquid Clients (src/clients/hyperliquid/)
- **Spot**: `HyperliquidSpotClient`
- **Perp**: `HyperliquidPerpClient`
- **Vault**: `HyperliquidVaultClient`, `HyperliquidVaultsClient`
- **Staking**: `ValidatorClient` (reads HypeDexer's `/info` first, Hyperliquid only as a fallback: `VALIDATORS_SOURCE`)
- **Deploy**: `HyperliquidSpotDeployClient`
- **Token details / fund fills**: read on demand by `TokenDetailsService` and `AfBuybacksService` (their own small clients, no poller)
- **Stats**: `HyperliquidSpotStatsClient`, `HyperliquidGlobalStatsClient`

#### B. Hypurrscan Clients (src/clients/hypurrscan/)
- **Auction**: `HypurrscanClient`
- **Validation**: `HypurrscanValidationClient`
- **Unstaking**: `HypurrscanUnstakingClient`
- **Spot USDC**: `SpotUSDCClient`
- **Fees**: `HypurrscanFeesClient`

### Standard Client Pattern

```typescript
export class ExampleClient extends BaseApiService {
  private static instance: ExampleClient;
  private static readonly API_URL = 'https://api.example.com';
  private static readonly REQUEST_WEIGHT = 20;
  private static readonly MAX_WEIGHT_PER_MINUTE = 1200;

  // Cache and polling
  private readonly CACHE_KEY = 'example:data';
  private readonly UPDATE_CHANNEL = 'example:updated';
  private readonly UPDATE_INTERVAL = 10000;
  private pollingInterval: NodeJS.Timeout | null = null;

  // Integrated services
  private circuitBreaker: CircuitBreakerService;
  private rateLimiter: RateLimiterService;

  private constructor() {
    super(ExampleClient.API_URL);
    this.circuitBreaker = CircuitBreakerService.getInstance('example');
    this.rateLimiter = RateLimiterService.getInstance('example', {
      maxWeightPerMinute: ExampleClient.MAX_WEIGHT_PER_MINUTE,
      requestWeight: ExampleClient.REQUEST_WEIGHT
    });
  }

  public static getInstance(): ExampleClient {
    if (!ExampleClient.instance) {
      ExampleClient.instance = new ExampleClient();
    }
    return ExampleClient.instance;
  }

  public startPolling(): void {
    // Polling logic with Redis caching
  }

  private async updateData(): Promise<void> {
    // Data retrieval and caching
  }

  public checkRateLimit(ip: string): boolean {
    return this.rateLimiter.checkRateLimit(ip);
  }
}
```

## 2. Client Initialization

### ClientInitializerService

The `ClientInitializerService` centralizes initialization:

```typescript
// In src/core/client.initializer.service.ts
export class ClientInitializerService {
  private static instance: ClientInitializerService;
  private clients: Map<string, any> = new Map();

  public initialize(): void {
    // Initialize all clients
    const spotClient = HyperliquidSpotClient.getInstance();
    this.clients.set('spot', spotClient);
    
    // ... other clients
    
    // Start polling for all
    this.startAllPolling();
  }
}
```

### Integration into the Application

```typescript
// In src/app.ts
const clientInitializer = ClientInitializerService.getInstance();
clientInitializer.initialize();
```

## 3. Service Layer (src/services/)

### Standard Service Pattern

Services use the Singleton pattern and often inherit from `BaseService` :

```typescript
export class ExampleService extends BaseService<
  ResponseType, 
  CreateInputType, 
  UpdateInputType, 
  QueryParamsType
> {
  private static instance: ExampleService;
  protected repository = exampleRepository;
  protected cacheKeyPrefix = CACHE_PREFIX.EXAMPLE;
  protected validationSchemas = {
    create: createSchema,
    update: updateSchema,
    query: querySchema
  };
  protected errorClasses = {
    notFound: ExampleNotFoundError,
    alreadyExists: ExampleAlreadyExistsError,
    validation: ExampleValidationError
  };

  public static getInstance(): ExampleService {
    if (!ExampleService.instance) {
      ExampleService.instance = new ExampleService();
    }
    return ExampleService.instance;
  }
}
```

### Service Types

#### A. Business Services
- **Market Data**: `SpotAssetContextService`, `PerpAssetContextService`
- **Staking**: `ValidationService`, `UnstakingService`
- **Vault**: `VaultsService`
- **Auth**: `AuthService`
- **Wallet**: `WalletService`
- **Project**: `ProjectService`, `CategoryService`

#### B. Utility Services
- **Global Stats**: `DashboardGlobalStatsService`
- **Fees**: `FeesService`
- **Bridged USDC**: `BridgedUsdcService`

#### Pure calculation modules

Some services have no I/O at all: data in, figures out, so that every route that needs a figure gets the same one.

- **Perpetuals rows** (`src/services/perps/perps.rows.ts`): turns the native contexts (`perp:raw_data`) and the HIP-3 universe snapshot (`hip3:universe`) into one `MarketRow` per tradable market and the aggregates of the Perpetuals Overview (totals, native / HIP-3 shares, per-DEX sums, price moves, funding, largest markets). `weighted-stats.ts` holds the weighted average, median and the leave-one-out test that decides which of the two leads. A market counts when it is not delisted (native) or not halted (HIP-3); a missing figure is `null`, never 0; the floors (`PRICE_MOVE_FLOOR_USD`, `FUNDING_FLOOR_USD`) are named constants returned with the result. Its contract (Zod schemas and the units of every field) is `src/contracts/perps/market-rows.ts`; the types are inferred from it and re-exported by `src/types/perps.types.ts`.
- **Perpetuals snapshot** (`src/services/perps/perps.snapshot.service.ts`): the one reader around that module. It picks the two copies the loops keep (`readPerpContextsCopy` for `perp:raw_data`, the HIP-3 universe service for `hip3:universe`), builds the rows once per 2 s with single flight, and gives them a `seq`, a build time `updatedAt`, a `readAt` (the oldest input's upstream read time, never the build time) and a status (`ok`, `stale`, `partial`, see `perps.health.ts`). Every `/perps/*` route is built from it, so two answers of one window carry the same `seq`. It never calls an upstream.
- **Perpetuals overview** (`src/services/perps/perps.overview.ts`, served by `perps.overview.service.ts`): the blocks of `GET /perps/overview` (`Block<T>`: `status`, `readAt`, `source`, `reasons`, `data`) from a snapshot and a read of the 24 h liquidations (`perps.liquidations.ts`: the stats and chart services reshaped, events with no side counted apart, the average recomputed, the last read kept a few seconds). Its contract is `src/contracts/perps/overview.ts`. `orderCost` and `twapFlow` (and the ribbon's `twap` cell) are the view scheduler's last values (`viewScheduler.peek`: no read, no wait; a build counts the Overview as open, which keeps them computed), `unavailable` with `ORDER_COST_NO_COPY` / `TWAP_NO_COPY` until the scheduler has computed them. `largest` and `dexes` take the caps copy as an optional input (`partial` without it, `stale` after 30 min); `categories` needs the categories copy (`unavailable` without it, `stale` after 3 h).
- **Perpetuals history** (`src/services/perps/perps.history.ts`, read by `perps.history.service.ts`): what the Overview keeps of its own past, from the hourly samples the metrics loop (BK-P-21) writes into `metric_snapshots`. Pure part: which stored sample stands for a moment (the closest within 90 minutes, by the time it was *read*, `meta.sampledAt`, since the row of an hour is rewritten every 5 minutes), "vs yesterday" for the ribbon (the value 24 h before from the Overview's own `perps_ov_*` series, so the same perimeter as the page, null for the first 24 hours), and the revenue block (the rolling fees figure and 30 UTC-day points, each the 24 h window read at the next 00:00 UTC, `exact` or `nearest`, a day without a sample named in `coverage.missing` and never zero-filled). Contract: `src/contracts/perps/revenue.ts`. The service reads the three series at most every 5 minutes per process, so no request reaches the database.
- **Perpetuals hourly table** (`src/services/perps/perps.market-hourly.ts` pure, `perps.market-hourly.service.ts` the sampler hand-off and the retention, `src/repositories/prisma/perp-market-hourly.repository.ts` the statements, `src/constants/perps.market-hourly.ts`): one row per market and UTC hour in `perp_market_hourly` (mark, open interest in units and dollars, 24 h volume, sampled funding; `funding_paid` belongs to the Funding page's loop). It is sampled by the metrics loop (BK-P-21) that already writes `perps_ov_oi`, from the very snapshot it just read: no loop of its own, no upstream call. Only a snapshot that is whole and `ok` is written (`snapshotUnfitReason`, shared with the Overview totals); an hour without one has no row and is reported by `missingHourRanges`, never zero-filled or copied. One batched upsert per pass (`unnest` of the whole market list); the last good sample of the hour wins, an older one never overwrites a newer. `readMarketHours` and `readGroupHours` (sums per hour for all / native / HIP-3 with the number of markets that have a row) are the reads the Perpetuals history routes will use. A daily job deletes rows older than 400 days in batches of 10,000 under a lock. `PERPS_MARKET_HOURLY_ENABLED=false` switches both off.
- **Perpetuals funding** (`src/services/perps/perps.funding.ts` pure, `perps.funding.service.ts` the view and the answer, `src/contracts/perps/funding.ts` the contract, `src/constants/perps.funding.ts`): the blocks of `GET /perps/funding`. The live blocks (`headline`, `lists`, `paid`, `pairs`, `cuts`) are worked out from the snapshot with the Overview's own helpers (`groupStats`, the floor, `fundingRanking`, `nextPaymentAt`), once per snapshot. `paid` is rate x 24 x open interest at the mark (positive: longs pay shorts) and is labelled approximate. `pairs` groups markets by ticker and keeps a ticker only if its listings' mark prices agree to 10 % (two tickers on the recorded reading name different things). The history blocks (`flips`, `averages`) come from one view of the scheduler (`perps:funding:history:v1`, 5 min open / 30 min idle) that runs one statement over `perp_market_hourly` (`readFundingDigest`: all markets, the windows 24 h, 7 d, 30 d, counted in whole UTC hours, the hour in progress included). The rate of an hour is the paid one when stored and the sampled one otherwise; each figure carries `basis` (`paid`, `sampled`, `mixed`) and its `coverage`, and is null under 80 % of the window. An empty table makes both blocks `unavailable` (`FUNDING_HISTORY_WARMING`), a table with no paid rate or an uncovered window makes them `partial`. A request reads the snapshot and the last copy; it starts no query and no upstream call. `PERPS_FUNDING_ENABLED=false` switches the view and the route off.
- **Perpetuals open interest** (`src/services/perps/perps.oi.ts` and `perps.oi-history.ts` pure, `perps.oi.service.ts` the view and the answer, `perps.oi-history.service.ts` the bounded series, `src/contracts/perps/oi.ts` the contract, `src/constants/perps.oi.ts`): `GET /perps/oi` and `GET /perps/oi/history`. The live blocks (`ribbon`, `byDex`, `byCategory`, `concentration`, `atCap`, the per-market list) are worked out from the snapshot with the Overview's own totals, once per snapshot. The changes (1 h, 24 h, 7 d) compare the live figure with the hourly table's sample nearest to the moment (row `hh:00` is the sample read about `hh:55`, so the 1 h change looks to the previous row; a neighbouring hour within 90 minutes is used and flagged `nearest`); a group's change is taken over the markets that have a figure at both ends and says how many; a missing sample is `null`, never 0. Those samples come from one view of the scheduler (`perps:oi:samples:v2`, 5 min open / 30 min idle) running one statement (`readOiSamples`); a request reads the snapshot and the last copy and starts no query. The history route is the only one that reads the table on request, bounded: the market is resolved through the registry (404 before any key), the window is one of 24, 168, 720, 2160, 8760 hours, two reads at once, an 8 s statement timeout and a Redis copy per series; one statement serves the three perimeters of a window. `limits` is built from the DEX ceilings copy of the reference loops (BK-P-56, on unless `PERPS_OI_LIMITS_ENABLED=false`): `unavailable` (`OI_LIMITS_NOT_READ`) with no copy, `stale` past three passes, `partial` when a DEX that has caps has no ceiling. `PERPS_OI_ENABLED=false` switches the views and both routes off.
- **Perpetuals funding history and paid rates** (`src/services/perps/perps.funding-history.ts` pure, `perps.funding-heat.service.ts` the hourly view, `perps.funding-history.service.ts` the bounded series on `perps.kept-copies.ts`, `perps.funding-paid.ts` pure and `perps.funding-paid.service.ts` the loops, `src/contracts/perps/funding-history.ts`, `src/constants/perps.funding-history.ts`, `perps.funding-paid.ts`): `GET /perps/funding/heat` (the 60 markets with the most open interest, 336 hourly cells on one `times` axis, one view of the scheduler once an hour: the 7 day answer is the end of the 14 day one) and `GET /perps/funding/history` (one market, 7, 14, 30 or 90 days, the OI history's bounds: registry 404, 2 reads at once, 8 s timeout, one Redis copy per market and window). A cell is the paid rate when stored, else the sampled one, with `paid` flags and a `basis` per market; a missing hour is null. The hour convention lives in one function (`paidHourOf`, `perps.market-hourly.ts`): row `H` describes H to H+1, a payment stamped T is the row `floor(T) - 1 h`. Two tail loops fill `funding_paid` (R-F1 native markets from HypeDexer, R-F2 HIP-3 markets from Hyperliquid: the 40 largest hourly, the rest every 6 h in id-hashed slots), **only with `PERPS_FUNDING_PAID_ENABLED=true`** (off by default: no loop, no client, no call); each resumes from the last stored hour (6 or 8 hours a call, nothing older than 48 h), uses the existing clients and meters, waits for the Hyperliquid weight gate, and upserts without touching any column but `funding_paid`. A handler never calls an upstream.
- **Perpetuals positioning** (`src/services/positioning/positioning.derive.ts` pure, `positioning.retention.service.ts`, `src/clients/hyperliquid/positioning/aggregate-positioning.client.ts` the loop, `src/services/perps/perps.positioning.ts` pure, `perps.positioning.service.ts` and `perps.positioning-leaderboard.service.ts` the answers, `src/repositories/prisma/positioning.repository.ts` the statements, `src/contracts/perps/positioning.ts`, `src/constants/perps.positioning.ts`): `GET /perps/positioning`, `/positioning/coin`, `/positioning/leaderboard`, `/positioning/hip3-leaderboard`. Everything is derived from the states the existing loop (`AggregatePositioningClient`, 80 `clearinghouseState` a minute) already reads, **after** its own outputs and each in its own try/catch: a 24 h copy of the aggregate (`positioning:aggregate:last`), the members (`positioning:members`), the hour's cohort (`positioning_snapshots.cohort`) and the hour's coins with 3 wallets or more (`positioning_coin_hourly`, 400 days). The two Redis copies are written on every tick; the two table writes only at the first tick of each 5-minute slot per instance (`POSITIONING_DB_WRITE_EVERY_MS`, so always at a new hour), a failed write retried at the next tick, so the hour keeps the last reading written, at most 5 minutes before its end, replaced in full. A handler never builds: `/top-traders/positioning` now reads the 120 s copy, else the 24 h one, else answers 503 `POSITIONING_WARMING`. The new routes serve the loop's copies as `stale` when it has stopped, and read the tables once a minute per window (coin: 5 min) through `KeptCopies`. The two rankings are scheduler views computed only while asked, through the `/indexer` cached services (shared Redis keys). With the HypeDexer proxy down, a cycle is skipped when the minute's Hyperliquid weight is over 800. `PERPS_POSITIONING_ENABLED`, `PERPS_POSITIONING_LEADERBOARD_ENABLED` and `PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED` switch the parts off.
- **Perpetuals order flow** (`src/services/perps/perps.fills-ring.ts` the ring, `perps.fills-fold.ts` and `perps.fills-rest.ts` pure, `perps.fills-feed.service.ts` the consumer, `perps.order-flow.ts` the blocks, `perps.order-flow-loops.service.ts` the two slow reads, `perps.order-flow.service.ts` the answer, `src/contracts/perps/order-flow.ts`, `src/constants/perps.order-flow.ts`): `GET /perps/order-flow?window=1h|24h`. The ring follows the shared HypeDexer live-data client as a third consumer (no socket or subscription of its own; `live-data.calls.test.ts` pins them): per fill one `notionalUsd >= 100000` test, then one row per TRADE (a trade is two fills sharing a trade id) in typed arrays, 30,000 rows and 24 h at most. A gap-fill (two REST pages, at most every 10 min) and a Redis copy of the trades of $500,000 and up (every 5 min when one changed) make a restart cheap; `coverage` says from when each size class is held in full, so a young ring never shows less as if it were all. `crossed` (who took the liquidity) is read from the frame when it carries one and inferred from the fee rates on REST rows; the liquidation marker is known on REST rows only; both are reported as unknown, with a reason, where they are. The running TWAP orders come from the TWAP view (`orders`, `isPerp`) valued at the snapshot's mids, with the live book's amounts when it follows the order (`exact`) and a time-based estimate otherwise. Two `ReferenceLoop`s keep the completed-trades summary (every 5 min) and the daily result (every 6 h, off unless `PERPS_ORDER_FLOW_DAILY_PNL_ENABLED=true`). A handler never calls an upstream. `PERPS_ORDER_FLOW_ENABLED=false` switches the feed, the loops and the route off.
- **Perpetuals market page** (`src/services/perps/perps.market.ts` pure blocks, `perps.market.service.ts` the answer, `perps.price-history.ts` and `perps.price-history.service.ts` the price line, `perps.market-events.ts` pure diff and `perps.market-events.service.ts` the tracker, `perps.market-closed.ts` and `perps.market-closed.service.ts` the closed-trades loop, `src/contracts/perps/market.ts`, `src/constants/perps.market.ts`): `GET /perps/market/:id` is thin on purpose, it carries only what no other route gives (row and rank, the market's folds of the large-trades ring and of the TWAP view, the closed summary, the journal); the history lines of the page stay on their own routes. A market id is checked against the registry before any key, fold or statement exists. The events tracker compares each whole snapshot with the state it keeps in Redis (no expiry) and writes the changes to `perp_market_events` under a unique key (market, kind, minute): a first run writes no event, a market is delisted only after 10 minutes out of whole snapshots. The closed-trades loop is off unless `PERPS_MARKET_CLOSED_ENABLED=true`. `PERPS_MARKET_PAGE_ENABLED=false` switches the page, the tracker and the loop off.
- **HIP-3 overview** (`src/services/hip3/hip3.digest.ts` pure digest, `hip3.metas.ts` pure view of `allPerpMetas`, `hip3.collateral.ts` the spot token names, `hip3.registry.ts` the DEX registry, `hip3.digest.service.ts` the digest per snapshot, `hip3.overview.ts` pure blocks, `hip3.overview.service.ts` the answer, `src/contracts/hip3/*`, `src/constants/hip3.ts`): `GET /hip3/overview` starts no upstream call and has no loop of its own. The sums, shares and weighted gap statistics are the Perpetuals ones (`PerpsRows.byDex`, `groupStats`, `share`), read from the snapshot or called, never written twice; the snapshot carries the HIP-3 universe it was built from (`PerpsSnapshot.universe`) so the halted markets and the data indexer's fees are one reading with the rows. A halted DEX or market is a fact (0), a figure not read is `null`, a share is `null` when its denominator is 0 or unknown. The `allPerpMetas` copy of this process is only peeked at (`OnDemandSnapshot.peek`), never fetched from a request; a DEX is named by the prefix of its slot's own markets (`slotDex`), not by position in another list. A DEX code is checked against the bounded registry (`HIP3_DEX_MAX`) before any key exists. The block that a later unit fills (`history`) answers `unavailable` with a `HIP3_*_NOT_BUILT` reason. **Registrations** (`hip3.registrations.ts` pure: row parser, cause classifier, digest, page filter; `.reader.ts` the Redis copy with a 30 s memo; `.service.ts` the loop; `.answer.service.ts` the route's answer; `src/contracts/hip3/registrations.ts`): one `ReferenceLoop` (lock `poll:hip3:registrations`) reads the perp deploy feed (Hypurrscan `/pastAuctionsPerp`, the entry BK-R-42 already shares, in wait-for-fresh mode so an old copy is never dated as new) at most every 5 min and keeps a bounded digest (2,000 newest attempts, causes, per-DEX creation dates) in `hip3:registrations:v1`. `GET /hip3/registrations` and the Overview's `registrations` block and `halted[].createdAt` only read that digest: no request reads the feed. A failure text no pattern knows is cause `other` with a reason, never dropped. Off with `HIP3_ENABLED=false` (503 on every route of `/hip3`, and the loop is not started). **Deploy auction** (`hip3.auction.ts` pure: price rule, `formula_gap` guard, next-start rule, parsers, blocks; `.service.ts` the loop and its read; `.reader.ts` the Redis copy with a 15 s memo, on the generic `hip3.copy.reader.ts` the registrations reader now also extends; `.answer.service.ts` the route's answer; `src/contracts/hip3/auctions.ts`): one `ReferenceLoop` (lock `poll:hip3:auction`, `HyperliquidReferenceClient.perpDeployAuctionStatus`, weight 20 behind the 800 gate, a read over the gate is deferred, never forced) reads the auction every 2 min (every look for 3 min after a slot ends) and the data indexer's `/hip3/auctions/history` only on a new slot, plus a 6 h safety read, under its own switch `HIP3_AUCTION_HISTORY_ENABLED`; both are kept as one copy in `hip3:auction:v1` (`ReferenceLoopConfig.everyMsOf` is the hook for the boundary cadence). `GET /hip3/auctions` and the Overview's `auction` block only read that copy and the registrations digest (the `byDex` and `causes` blocks are counts of the same digest, written nowhere else): no request reads an upstream. What the sources return right after a take or an expiry has never been recorded, so those cases are `ended_unknown` or a `partial` block with a reason, never a figure. **DEX registry and reference** (`hip3.registry.copy.ts` pure: the two answer parsers, the calls a pass makes, the merge; `hip3.registry.service.ts` the loop, the same `ReferenceLoop` as the others, lock `poll:hip3:registry`; `hip3.reference.ts` pure: the three blocks; `hip3.reference.reader.ts` the three Redis readers on `hip3.copy.reader.ts` and `Hip3ReferenceReader`, 30 s memo; `src/contracts/hip3/registry.ts`; no route yet, the DEXs tab's routes read the reader): one loop asks Hyperliquid `perpDexStatus` for each DEX of the caps copy and `delegatorSummary` for each distinct deployer (10 and 9 on 2026-12-07, 380 weight a pass, one call a minute, so a pass lasts about 18 minutes and no minute carries more than 20; each behind the 800 gate, asked right before the call, and deferred, never forced; one attempt per call, no retry on a 5xx) every hour, a pass that left an entry unread being completed 10 minutes after its last read, and keeps one copy `hip3:registry:v1` with a read time on every entry: a call that fails leaves that entry's older value and older date, a DEX is never dropped for a failed call and a deposit or a stake not read is absent, never 0. The deployers and the DEX list come from the caps copy, which now also keeps the roles and funding fields of the `perpDexs` answer it already read, and the limits copy keeps the per-market size cap: additive optional fields on the Perpetuals copies, no extra call, an old copy still parses. The reader gives the registry, caps and limits pieces each with its own status (`unavailable` with no copy, `stale` when old, `partial` when entries or fields are missing) and a reason, and serves the held copy while Redis fails. Off with `HIP3_ENABLED=false`: the loop is not started.
- **HIP-3 DEXs tab and DEX page** (`src/services/hip3/hip3.dexs.ts` and `hip3.dex.ts` pure blocks, `hip3.roles.ts` the roles and shared addresses, `hip3.parts.ts` the shared inputs of every HIP-3 block, `hip3.answer.ts` the serializer and ETag, `hip3.dexs.service.ts` and `hip3.dex.answer.service.ts` the answers, `src/contracts/hip3/dexs.ts`): `GET /hip3/dexs` and `GET /hip3/dexs/:dex` start no upstream call, loop, query or write. They fold the digest of the Overview (which now also carries per-DEX details: growth split, markets near their cap, margin modes, widest gaps), the registry, caps and limits pieces of the reference reader and the registrations digest. `:dex` is matched case-insensitively against the registry before any copy is read (404 `HIP3_DEX_UNKNOWN`), so one answer is held per DEX of the registry and never per code asked; a halted DEX answers 200. Each block has its own status and reasons; a missing copy gives `partial` or `unavailable`, never a 0. Switched off with `HIP3_ENABLED=false`.
- **HIP-3 history** (`src/services/hip3/hip3.history.ts` pure day rules, series, figures and blocks, `hip3.history.service.ts` the four scheduler views `hip3:history:v1:{7d,30d,90d,all}`, `hip3.history.answer.service.ts` the held answers of the section and of a DEX, `src/contracts/hip3/history.ts`, `PerpMarketHourlyRepository.readDexDays` and `readFirstHip3Hour`): a UTC day is read at the 23:00 row of our own hourly table (its volume is the rolling 24 h figure at that moment, never a sum), a missing day is null and counted, today is flagged incomplete, the days before the table started are not missing. A route only peeks the view (marks it watched, never computes), the DEX route is a slice of the section's view and resolves its code against the registry first, and the Overview takes its `history` block and the sparklines of `byDex` from the 30-day copy. No upstream, no new index.
- **HIP-3 share** (`src/services/hip3/hip3.share.ts` pure coverage rule, sums and blocks, `hip3.share.service.ts` the one shared copy, `src/contracts/hip3/share.ts`, `PerpMarketHourlyRepository.readDayEnds`): HIP-3 against all perps by UTC day, from the 23:00 rows the sampler wrote (never the rows of the start-up fill, which holds only the markets it could read). A day is null, with its reason, when it was not sampled or when the markets that traded on the 7 sampled days before and are absent held more than 2% of the native or of the HIP-3 figure, so a share never moves because the table covers other markets. The categories are the current list applied to every day. No upstream, no new index.
- **HIP-3 top traders** (`src/services/hip3/hip3.traders.ts` pure mapping and block, `hip3.traders.service.ts` the scheduler views `hip3:traders:v1:{dex}`, `hip3.traders.answer.service.ts` the held answers, `src/contracts/hip3/traders.ts`; the rows are read by the Positioning parser `readHip3ProviderRows`, one parser of the data indexer's `/hip3/leaderboard`): `GET /hip3/dexs/:dex/traders` only peeks one view per DEX, which the scheduler computes while the DEX's page is watched (hourly, every 6 hours for a halted DEX, 3 credits a read) through the cached `IndexerHip3Service.getLeaderboard`; `:dex` is resolved against the registry first, so at most one view and one answer exist per DEX of the registry. The ranking is over a `rolling` window the provider does not size (two readings 33 hours apart show less volume later), a rank is the row's position in the provider's answer, a row that cannot be read is counted and leaves a hole, the zero address is kept and flagged, an empty list is an answer (`partial`, no row), and a failed read is not repeated for 10 minutes. Off with `HIP3_TRADERS_ENABLED=false`: the route answers 200 with the block `unavailable` and no view is started.
- **HIP-3 events journal** (`src/services/hip3/hip3.events.ts` pure rules and state, `hip3.events.copies.ts` which copy may be read, `hip3.events.service.ts` the tracker on the shared loop `src/services/journal/journal.tracker.ts` (the market page's tracker uses it too), `hip3.events.views.ts` the scheduler view `hip3:events:v1`, `hip3.events.view.ts` the block and the halt date, `hip3.events.answer.service.ts` the held answers, `src/repositories/prisma/hip3-dex-event.repository.ts`, `src/contracts/hip3/events.ts`): every minute the tracker compares the digest, metas, caps, limits and registry copies with what it saw last and writes to `hip3_dex_event` each change that held 10 minutes (listed, halted, resumed, fee scale, growth mode, the four roles, cap, stake under the line, a withdrawal queue starting); the first run only seeds, and a copy that is missing, stale or partial gives no reading, so it can never look like something that disappeared. `GET /hip3/events?dex=&kind=` only peeks the view (the 300 newest rows of this journal united with the HIP-3 markets of `perp_market_events`, refreshed right after a write) and slices it in memory; `dex` is resolved against the registry first. `halted[].haltedSince` of the Overview and the identity of the DEX page come from the journal only when it saw the halt, else null with `haltedSinceReason`. No upstream call anywhere. Off with `HIP3_EVENTS_ENABLED=false`.
- **Perpetuals series** (`src/services/perps/perps.series.ts` pure, `perps.series.service.ts` the loops, `perps.series.reader.ts` the reader, `src/constants/perps.cache.ts` keys): the 7 day hourly price and funding lines behind `GET /perps/series` and `chg7d`. Two `SeriesLoop`s (prices, funding) follow the markets of the Overview's ranked lists (`wantedMarkets`), each under its own renewed distributed lock (one writer), and keep one JSON per group in Redis (`perps:series:*:v1`, 4 h). A tick does nothing unless a line is due (own copy, no lock, no Redis read); once an hour every line is read again from hh:01, one at a time, spread over 4 minutes; a market that enters the lists is read at the next tick; a market out of the lists for 3 h, or a line not read for 3 h, is dropped. Prices come from HypeDexer `/info` `candleSnapshot` (through the BK-L-27 pacing) with Hyperliquid as the fallback when it fails or has no candle; funding from Hyperliquid `fundingHistory`. Both Hyperliquid clients extend `BaseApiService`, so the weight meter counts them, and no Hyperliquid read is sent while the minute is over the fast-poll ceiling. The reader (`PerpsSeriesReader`) shares one `MGET` per minute per process between the route and the snapshot, which fills `chg7d` (mark / open of the first candle, null under 6 days or with no line). A route handler never reads upstream.
- **HIP-4 overview** (`src/services/hip4/hip4.markets.ts` pure parsers of `outcomeMeta` and `outcomeTemplates`, `hip4.markets.service.ts` the loop, `hip4.markets.reader.ts` and `hip4.contexts.reader.ts` the Redis readers, `hip4.registry.ts` the registries and the deployer rule, `hip4.digest.ts` the pure digest, `hip4.digest.service.ts` the digest per version of its inputs, `hip4.overview.ts` pure blocks, `hip4.overview.service.ts` the answer, `src/clients/hyperliquid/outcome/outcome.client.ts`, `src/contracts/hip4/*`, `src/constants/hip4.ts`): the same shape as the HIP-3 section. One `ReferenceLoop` (lock `poll:hip4:markets`) reads `outcomeMeta` at every 60 s look and `outcomeTemplates` once an hour, **directly from Hyperliquid** (the data indexer's `/info` relay answers `Unknown type` to both, so the rule of reading the relay first has nothing to read; weight 20 each, behind the 800 gate, one attempt, deferred and never forced) and keeps one copy in `hip4:markets:v1`. It is the one read of these two types for the process: `readHlOutcomeIds` and `fetchHlOutcomeTemplates` of `indexer-hip4.service.ts` take the copy first (`Hip4MarketsReader.freshOutcomeIds`, `freshTemplateRows`: fresh and complete only) and read Hyperliquid themselves otherwise, so their behaviour and tests are unchanged. The contexts (24 h contracts and supply of each `#` side coin) come from the spot poller's own copy (`spot:raw_data` with its write time), never a call of ours. `GET /hip4/overview` starts no upstream call, query or write. A market is a question or an outcome that no question lists (the named and fallback outcomes of a question belong to it); a deployer is the registry's `venue` of the market's outcomes, `protocol` when none, never the `venue` of a fill (`deployerOfFill` attributes a fill from its coin); the closing time is the first readable of `time`, `scheduledStart`, `scheduledDecision`, `expiry`, `decisionDeadline`, never `resolutionDeadline` (the limit to settle by, not a closing time); collateral is our own method (supply of side 0 for an isolated outcome, the No supplies plus the constant Yes minus No difference for a question), and says `method: 'ours'`. A figure that needs a missing input is `null`, never 0, with a reason on the block. The blocks that later units fill (`activity`, `moves`, `latestSettled`) answer `unavailable` with a `HIP4_*_NOT_BUILT` reason. The same digest serves `GET /hip4/deployers` and `GET /hip4/deployers/:venue` (`hip4.deployers.ts` and `hip4.deployer.ts` the pure blocks, `hip4.deployers.service.ts` and `hip4.deployer.service.ts` the answers, `hip4.delegations.ts` what each registry entry delegated in both shapes, `hip4.fees.ts` what a fee scale means, `hip4.parts.ts` and `hip4.rows.ts` the inputs and row lists shared with the Overview): the market list copy now also keeps each deployer's `subDeployers` (no new read), a `:venue` is resolved against the registry (the copy's entries and `protocol`, case-insensitive, 404 before the contexts or any answer is read), the amounts of fees and the results held answer `null` or `unavailable` with `HIP4_FEES_NOT_BUILT` and `HIP4_SETTLEMENTS_NOT_BUILT`, and a name that is not a registry entry (`protocol`) has no address and no delegation (`HIP4_NOT_A_REGISTRY_ENTRY`). The generic reader of a loop's copy (`src/utils/copyReader.ts`), the figures serializer (`src/utils/serializeFigures.ts`) and the not-built block (`unavailableBecause`) are shared with the HIP-3 section. Off with `HIP4_ENABLED=false` (503 on every route, no loop) or `HIP4_MARKETS_ENABLED=false` (no loop).
- **Perpetuals reference** (`src/services/perps/perps.reference.ts` pure, `perps.reference.service.ts` the loops, `perps.reference.reader.ts` the reader): the open interest caps and categories behind `capUsd`, `capUsedPct`, `atCap`, `category` and the `categories` block. Two `ReferenceLoop`s (caps every 10 min, categories every hour), each under its own renewed distributed lock, keep one JSON each in Redis (`perps:caps:v1` 1 h, `perps:categories:v1` 6 h); a third, on by default since 2026-12-14 and off with `PERPS_OI_LIMITS_ENABLED=false` (BK-P-56), keeps every hour the ceilings of the DEXes that have caps (`perpDexLimits`, one call per DEX, 3 credits measured 2026-12-08, `perps:limits:v1` 6 h, stale after 3 h, each DEX with its own read time) for the `limits` block of `/perps/oi`, taking its DEX list from the caps copy and reading the relay first and Hyperliquid when it fails or answers another shape; a tick does nothing unless the copy is older than its period. Caps come from HypeDexer `/info` (`perpDexs`, then `perpsAtOpenInterestCap` per DEX that has caps) through `viaInfoProxy`, Hyperliquid when it fails; categories only from Hyperliquid (`perpCategories`, which the relay does not answer). A list that cannot be read keeps its previous version with its own read time; no Hyperliquid read is sent while the minute is over the fast-poll ceiling (the pass is deferred a minute, not failed). The reader shares one `MGET` (three keys) per minute per process between the snapshot and every route. Categories are lower-cased (Hyperliquid writes `FX` and `fx`); a HIP-3 market with no entry is `other` and counted in `unclassified`; without a categories copy the HIP-3 `category` is null, never guessed.
- **HIP-4 live fills** (`src/services/hip4/hip4.fills-feed.service.ts` the consumer of the shared live socket, `hip4.fill-lines.ts`, `hip4.fills-state.ts`, `hip4.fee-counters.ts` and `hip4.price.ts` pure, `hip4.fills.service.ts` the answer, `src/contracts/hip4/fills.ts` and `price.ts`): the last trade of each outcome coin, the lines of `GET /hip4/fills` and daily counters that are floors. The shared `NormalizedFill` carries `fee` and `feeToken` for it (optional; the order alerts, the large-fills ring and the TWAP book do not read them). The deployer of a fill comes from the outcome in its coin and the market list, never from the fill's `venue`.
- **HIP-4 Markets tab** (`GET /hip4/markets`: `src/services/hip4/hip4.markets-tab.ts` pure blocks, `hip4.markets-tab.service.ts` the answer, `src/contracts/hip4/markets-tab.ts`; `contracts/hip4/markets.ts` is the loop's copy, not this answer): a view of the same digest, built at each request. States, closing windows, the sort by closing time and the 14-day schedule are all judged at the reading of the market list (`hip4StatusAt`). A row is the shared market row plus its price (`withPrices`, the same function the deployer page uses). `odds` (`hip4.odds.ts`) sets the "above X at T?" markets of one asset, closing time and deployer side by side; a strike that contradicts another is marked. The order books are not read: `quotes` is `unavailable` with `HIP4_BOOKS_NOT_BUILT`, the sum of a question is null with the same reason, and `sort=spread` or `priced` are refused until a later unit reads them.
- **HIP-4 Activity tab** (`GET /hip4/activity` and `/activity/history`: `src/services/hip4/hip4.activity.ts` and `hip4.activity-history.ts` pure blocks, their two `.service.ts`, `src/contracts/hip4/activity.ts`): `hip4.analytics.ts` parses the provider's `/hip4/analytics` (the bucket in progress dropped, with a 10 minute margin after its end; malformed and contradicting rows dropped and counted, an identical repeat kept once and not counted), `hip4.analytics.service.ts` keeps the daily and hourly series warm as two `viewScheduler` views (`HIP4_ANALYTICS_ENABLED`, on unless `false`), and `hip4.size-counters.ts` counts the trade lines of the live fills by size over 24 hourly buckets. A step is a day whose fills at least doubled on the day before, confirmed over the seven days that follow against the seven before (fills at least doubled, and at least 1.67 times more than the buy notional), so it is only known a week later; no mean of hours is taken across one. `where` and `mostTraded` are the Overview's digest, never a second count.
- **HIP-4 Settled tab and settlement tracker** (`GET /hip4/settled`: `src/services/hip4/hip4.settlements.service.ts` the one writer, over the pure `hip4.settled-tracker.ts` (what left the list), `hip4.settled-sources.ts` (`settledOutcome`, the provider's settlement and market rows) and `hip4.settled-book.ts` (one result per outcome); `hip4.settled-store.ts` the Redis store by UTC day; `hip4.settled.ts` the pure blocks, `hip4.settled.reader.ts` and `.service.ts` the route's side; `src/contracts/hip4/settled.ts` and `settled-store.ts`): a market that leaves the list is a departure, not a result, until Hyperliquid's answer or the provider's list makes one (`detected` rows carry the time the market was seen gone, true to `uncertaintyMs`, never counted in the delay). The provider's rows carry no name: the recurring markets are named from its market list. Everything is in Redis, so a restart goes on from there and finds what left meanwhile. Switch `HIP4_SETTLEMENTS_ENABLED`; budgets BK-P-83, BU-HL-35, BU-HD-63 and 64.
- **Spot section** (`src/services/spot/section/` what its pages share: the market model made from the spot poller's copy, the one market cap rule, the token registry, the holder checks and the daily volumes loops; `src/services/spot/overview/` the blocks of `GET /spot/overview` and the service that serializes them; `src/routes/spot/spot.routes.ts`; contracts in `src/contracts/spot/`, constants in `src/constants/spot.ts`; switches `SPOT_ENABLED`, `SPOT_DAILY_VOLUMES_ENABLED`, `SPOT_HOLDER_CHECKS_ENABLED`).
- **HIP-4 market page** (`GET /hip4/market/:kind/:id` and `/candles?outcome=`: `src/services/hip4/hip4.market-page.ts` pure, `hip4.market-page.service.ts` the answer, `hip4.candles.ts` the candles, an instance of the watched candle service `src/services/candles/watched-candles.ts`, `src/contracts/hip4/market-page.ts`): an open market is a view of the same digest, a settled one is read from the settlement store, which holds no rules, side names or life totals (the answer lists them as gone). The candles are the one upstream read of the page: a 1 s tick reads a coin asked for in the last 5 minutes, at most every 2 minutes, through the provider's `/info` relay first and Hyperliquid (behind the 800 gate) when it fails; no handler waits for it, so the first request of a coin answers `HIP4_CANDLES_NOT_READ`. At most 40 reads start in a minute, 24 of them of a whole window; a coin that leaves the 48 held keeps its Redis copy. State in one process (two instances read twice). The order book is not served: the front reads the public `l4book`.
- **Spot section** (`src/services/spot/section/` what its pages share: the market model made from the spot poller's copy, the one market cap rule, the dollar volume by day, the token registry, the holder checks and whose lists they read, the copy-made answer with its ETag (`spot.answer.ts`), the daily volumes loop, the order books loop with the one rule for spread, depth and cost (`spot.book.ts`) and the live fills consumer with its state (`spot.fills-feed.service.ts`, `spot.fills.ts`); `src/services/spot/overview/`, `src/services/spot/markets/`, `src/services/spot/tokens/`, `src/services/spot/token/`, `src/services/spot/launches/` and `src/services/spot/order-flow/` the blocks of `GET /spot/overview`, `GET /spot/markets`, `GET /spot/tokens`, `GET /spot/token/:index`, `GET /spot/launches` and `GET /spot/order-flow` and the services that serialize them (the page of one token also has its candles, `spot.token.candles.ts`: the generic watched candle service of `src/services/candles/watched-candles.ts`, one instance for hours and one for days; the Order flow tab reads the spot TWAPs from the shared Perpetuals TWAP view, `perps:twap:v1`, which keeps them apart through `spot.twap-tally.ts`, and the trades from the live fills); `src/routes/spot/spot.routes.ts`; contracts in `src/contracts/spot/`, constants in `src/constants/spot.ts`; switches `SPOT_ENABLED`, `SPOT_DAILY_VOLUMES_ENABLED`, `SPOT_HOLDER_CHECKS_ENABLED`, `SPOT_BOOKS_ENABLED`, `SPOT_FILLS_ENABLED`, `SPOT_CANDLES_ENABLED`).
- **Hourly records** (`src/services/hourly/hourly.recorder.ts`, the loop; `src/services/spot/section/spot.book-hourly.ts` and `src/services/hip4/hip4.mid-hourly.ts`, what each writes; repositories `spot-book-hourly` and `hip4-mid-hourly`): one row an hour of the spot books and of the HIP-4 mids, made from copies the process already holds, in the historical database. No route reads them yet.
- **Reads of the hourly records** (`GET /spot/book-hours`: `src/services/spot/book-hours/`; `GET /hip4/odds-moves`: `src/services/hip4/hip4.odds-moves*.ts`; `src/constants/hourly-records.ts`): the cost of an order by hour of the day and the HIP-4 odds that moved, one bounded statement kept in Redis, no upstream call. Each follows the switch of its recorder.
- **Perpetuals reference** (`src/services/perps/perps.reference.ts` pure, `perps.reference.service.ts` the loops, `perps.reference.reader.ts` the reader): the open interest caps and categories behind `capUsd`, `capUsedPct`, `atCap`, `category` and the `categories` block. Two `ReferenceLoop`s (caps every 10 min, categories every hour), each under its own renewed distributed lock, keep one JSON each in Redis (`perps:caps:v1` 1 h, `perps:categories:v1` 6 h); a third, off until the product owner turns it on (`PERPS_OI_LIMITS_ENABLED=true`, BK-P-56), keeps every hour the ceilings of the DEXes that have caps (`perpDexLimits`, one call per DEX, 3 credits measured 2026-12-08, `perps:limits:v1` 6 h, stale after 3 h, each DEX with its own read time) for the `limits` block of `/perps/oi`, taking its DEX list from the caps copy and reading the relay first and Hyperliquid when it fails or answers another shape; a tick does nothing unless the copy is older than its period. Caps come from HypeDexer `/info` (`perpDexs`, then `perpsAtOpenInterestCap` per DEX that has caps) through `viaInfoProxy`, Hyperliquid when it fails; categories only from Hyperliquid (`perpCategories`, which the relay does not answer). A list that cannot be read keeps its previous version with its own read time; no Hyperliquid read is sent while the minute is over the fast-poll ceiling (the pass is deferred a minute, not failed). The reader shares one `MGET` (three keys) per minute per process between the snapshot and every route. Categories are lower-cased (Hyperliquid writes `FX` and `fx`); a HIP-3 market with no entry is `other` and counted in `unclassified`; without a categories copy the HIP-3 `category` is null, never guessed.
- **Perpetuals order cost and TWAP** (`perps.ordercost.ts` / `perps.twap.ts` pure, `perps.ordercost.service.ts` / `perps.twap.service.ts` the views): two views of the scheduler. Order cost: the 8 largest markets by 24 h volume, one `/market/slippage/{coin}` call each (the three sizes in one answer), every 15 min while the Overview is open and every hour otherwise; the hour in progress stands for now once it holds 15 recorded minutes, else the previous hour; a market the indexer has no book for or fails on is read from Hyperliquid's `l2Book` (20 levels, a size the book cannot hold is null) with `source: hyperliquid`, only while the weight minute has room; a market neither can read keeps its last row with its own older read time for 2 hours. TWAP: worked out every 30 s only while the Overview is open from the shared TWAP source (`IndexerTwapsService.getTwapSource` and `getTwapSourceDeep`, no read of its own): free-text statuses grouped (`activated` running, `waitingForTrigger` waiting, `finished`, `terminated`/`stopped`/`canceled` stopped, `error*` error, anything else `other` and named), perpetual markets only (`utils/twap-coin.ts`), the flow over finished and stopped TWAPs, and a cut detected from the deep walk (every deep page full: 6,000 rows, `PAGE` and `MAX_PAGES` of the service), with `coverage.hours` the span the newest rows reach back to. `ViewScheduler.peek` is the read for blocks served from copies: the last value or null, never computes, never waits.
- **Perpetuals liquidity** (`perps.liquidity-books.ts` pure book maths, `perps.liquidity.ts` pure page logic, `perps.liquidity.service.ts` the books loop, `perps.liquidity.answer.service.ts` and `perps.liquidity.history.service.ts` the two routes, `perps.liquidity.cost.ts` the paid cost view, `perps.liquidity.store.ts` Redis rows, `perps.liquidity.retention.service.ts`): one loop under one lock reads `l2Book` (weight 2, through `HyperliquidBookClient` and the gate `hyperliquidHasRoom`) for what is due by its persisted `readAt` (the 48 tier A markets every 5 min, the others hourly), one call at a time at least 1 s apart, at most 60 markets a pass, and stops at the first call over the gate. A market takes the exact book plus one or two aggregated books (`nSigFigs`) chosen from the exact book's reach; each band and side comes from the finest book that reaches it (a bucket book gives a lower bound `usd` and an `upperUsd`; a side no book reaches is null with `LIQUIDITY_BAND_NOT_COVERED`; an empty, one-sided or crossed book has no mid and says why). Rows are kept per market in Redis and written to `perp_liquidity_hourly` (first read of the hour plus a close sample from minute 50; the order-cost passes write the three slip columns, never the book columns). The routes read copies only and start no read. The extended order cost is a second view of `PerpsOrderCostService` (`extended()`), off by default and computed only while watched.
- **Relay-first reads of the background loops** (`relayFirstRead` in `src/services/perps/perps.reference.service.ts`, `HypeDexerInfoClient` in `src/clients/hypedexer/rest/info/info.client.ts`, `infoSourceEnv` in `src/utils/env.ts`): the rule of the product owner is the data indexer first and Hyperliquid as a fallback. A loop reads through the data indexer's `/info` relay (Hyperliquid's own request types in the same shape, billed in credits, costing no Hyperliquid weight) and, when that read fails (error, timeout, refusal, or an answer its parser refuses: parse inside the relay read), reads Hyperliquid for that same read, behind the 800 weight gate asked only before a Hyperliquid call (deferred, never forced). The breaker is the `hypedexer-info` one the client already holds (after 5 failures in a row the reads go straight to Hyperliquid for 30 s, then the relay is tried again) and `viaInfoProxy` logs one warning per outage. The spot deploy state, the positioning cohort and the DEX ceilings already worked this way; the HIP-3 registry (`HIP3_REGISTRY_SOURCE`), the HIP-3 auction (`HIP3_AUCTION_SOURCE`) and the Liquidity books (`PERPS_LIQUIDITY_SOURCE`) now share this one mechanism. Each of the three settings is `relay` (the default) or `hyperliquid` (no relay wired: the loop reads Hyperliquid alone, as before). What a copy says about its source: a `source` that is written only when the relay answered (`hypedexer`), absent for Hyperliquid's own answer. A new loop that reads Hyperliquid reads the data indexer first (docs/DATA_BUDGET.md §1).

### Client-Service Connection

```typescript
// Example: Service using a client
export class ExampleService {
  private readonly client: ExampleClient;
  
  constructor() {
    this.client = ExampleClient.getInstance();
    this.setupSubscriptions(); // Listen for client updates
  }
  
  private setupSubscriptions(): void {
    redisService.subscribe(this.UPDATE_CHANNEL, (message) => {
      // Process client updates
    });
  }
}
```

## 4. Route Layer (src/routes/)

### Route Structure

```
src/routes/
├── auth.routes.ts          # Authentication
├── globalStats.routes.ts   # Global stats
├── health.routes.ts        # App health
├── spot/                   # Spot routes
│   ├── marketSpot.routes.ts
│   ├── spotStats.routes.ts
│   └── auction.routes.ts
├── perp/                   # Perp routes
├── vault/                  # Vault routes
├── staking/                # Staking routes
├── wallet/                 # Wallet routes
├── project/                # Project routes
├── educational/            # Educational routes
└── fees/                   # Fees routes
```

### Standard Route Pattern

```typescript
import { Router, Request, Response, RequestHandler } from 'express';
import { ExampleService } from '../services/example.service';
import { marketRateLimiter } from '../middleware/apiRateLimiter';
import { validatePrivyToken } from '../middleware/authMiddleware';
import { validateRequest } from '../middleware/validation/validation.middleware';
import { exampleSchema } from '../schemas/example.schema';

const router = Router();
const exampleService = ExampleService.getInstance();

// Global middlewares for all routes
router.use(marketRateLimiter);

// Route with validation and authentication
router.post('/example', 
  validatePrivyToken,                    // Auth middleware
  validateRequest(exampleSchema),        // Validation middleware
  (async (req: Request, res: Response) => {
    try {
      const result = await exampleService.create(req.body);
      res.json({
        success: true,
        data: result
      });
    } catch (error) {
      // Standard error handling
      if (error instanceof ExampleError) {
        return res.status(error.statusCode).json({
          success: false,
          error: error.message,
          code: error.code
        });
      }
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR'
      });
    }
  }) as RequestHandler
);

export default router;
```

## 5. Middleware Layer (src/middleware/)

### Middleware Types

#### A. Authentication
```typescript
// src/middleware/authMiddleware.ts
export const validatePrivyToken = (req: Request, res: Response, next: NextFunction): void => {
  // Privy token validation
  // req.user injection
}
```

#### B. Validation
```typescript
// src/middleware/validation/validation.middleware.ts
export const validateRequest = (schema: AnyZodObject): RequestHandler => {
  // Zod validation
  // Caching of validations
}
```

#### C. Rate Limiting
```typescript
// src/middleware/apiRateLimiter.ts
export const marketRateLimiter = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  // Multi-level rate limiting (burst, minute, hour)
  // Redis for counting
}
```

#### D. Security
```typescript
// src/middleware/security.middleware.ts
export const securityHeaders = (req: Request, res: Response, next: NextFunction) => {
  // Security headers (CSP, HSTS, etc.)
}
```

#### E. Sanitization
```typescript
// src/middleware/validation/sanitization.middleware.ts
export const sanitizeInput = (req: Request, res: Response, next: NextFunction) => {
  // User input sanitization
}
```

## 6. Complete Data Flow

### Example: Spot Markets Route

```
1. Client makes a request → GET /api/spot/markets
2. Middlewares applied:
   - securityHeaders
   - marketRateLimiter
   - sanitizeInput
3. Route handler called
4. Service SpotAssetContextService.getMarkets()
5. Service reads from Redis (client cache)
6. If cache empty, trigger client update
7. HyperliquidSpotClient makes API call
8. Data processed and cached
9. Service returns data
10. Route returns JSON response
```

### Polling and Updates

```
1. Client starts polling (setInterval)
2. Client makes external API call
3. Data processed and stored in Redis
4. Message published on Redis channel
5. Subscribed services receive notification
6. Local caches updated if necessary
```

## 7. Error Handling

### Error Hierarchy

```typescript
// Base errors
export class BaseError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
}

// Domain-specific errors
export class SpotError extends BaseError {}
export class PerpError extends BaseError {}
export class VaultError extends BaseError {}
// etc.
```

### Error Handling in Routes

```typescript
try {
  const result = await service.method();
  res.json({ success: true, data: result });
} catch (error) {
  if (error instanceof DomainError) {
    return res.status(error.statusCode).json({
      success: false,
      error: error.message,
      code: error.code
    });
  }
  res.status(500).json({
    success: false,
    error: 'Internal server error',
    code: 'INTERNAL_SERVER_ERROR'
  });
}
```

## 8. Patterns and Best Practices

### A. Singleton Pattern
- All major clients and services
- Avoid multiple instances
- Share state and resources

### B. Circuit Breaker
- Protection against failed external APIs
- Fail-fast in case of issues
- Automatic recovery

### C. Rate Limiting
- Protection against abuse
- IP and endpoint-based limits
- Multi-level (burst, minute, hour)

### D. Caching Strategy
- Redis for distributed cache
- Intelligent invalidation
- Appropriate TTLs based on data

### E. Polling Strategy
- Optimized intervals by data type
- Error handling with retry
- Avoiding concurrent calls

## 9. How to Add a New Route

### Standard Steps

1. **Create the Client** (if necessary)
```typescript
// src/clients/provider/new.client.ts
export class NewClient extends BaseApiService {
  // Standard pattern
}
```

2. **Create the Service**
```typescript
// src/services/new.service.ts
export class NewService extends BaseService {
  // Standard pattern
}
```

3. **Create the Repository** (if database)
```typescript
// src/repositories/new.repository.ts
export class NewRepository implements BaseRepository {
  // CRUD operations
}
```

4. **Create Types**
```typescript
// src/types/new.types.ts
export interface NewData {
  // Data structure
}
```

5. **Create Schemas**
```typescript
// src/schemas/new.schema.ts
export const newSchema = z.object({
  // Zod validation
});
```

6. **Create Routes**
```typescript
// src/routes/new.routes.ts
const router = Router();
const newService = NewService.getInstance();

router.use(marketRateLimiter);

router.get('/', async (req, res) => {
  // Handler
});

export default router;
```

7. **Integrate into the App**
```typescript
// src/app.ts
import newRoutes from './routes/new.routes';
app.use('/api/new', newRoutes);
```

8. **Add to ClientInitializer** (if client)
```typescript
// src/core/client.initializer.service.ts
const newClient = NewClient.getInstance();
this.clients.set('new', newClient);
```

## 10. Debugging and Monitoring

### Logs
- `logDeduplicator` to avoid duplicate logs
- Structured logs with context
- Appropriate levels (info, warn, error)

### Metrics
- Rate limiting by IP
- API response times
- Errors by endpoint
- Cache utilization

### Health Checks
- Route `/health` to check status
- External service checks
- Client and connection status

This architecture allows for easy extensibility and simplified maintenance. Each layer has its responsibility and patterns are consistent across the application.

## 11. HypeDexer (HL Indexer) REST expansion

**OpenAPI source:** `docs/hypedexer_endpoints.json` (refresh from `https://api.hypedexer.com/openapi.json` if needed). **Inventory:** `npm run hypedexer:inventory` → `docs/hypedexer_endpoints.inventory.md`.

### Folder layout (new code)

- `src/clients/hypedexer/rest/<domain>/` — **all** HL Indexer HTTP clients: pass-through (`/indexer/*`) and **polling** clients used by legacy app routes (`liquidations/`, `toptraders/`, `activeusers/`, `builders/builders-list-poller.client.ts` alongside `builders-indexer.client.ts`). One domain per folder; keep files under ~300 lines; split if needed.
- `src/clients/hypedexer/websocket/` — WebSocket clients (unchanged).

### Public HTTP surface

New passthrough routes are mounted under **`/indexer/...`** (e.g. `/indexer/fills`, `/indexer/users/leaderboard`, `/indexer/overview/...`) to avoid colliding with `/user` (auth) and existing `/liquidations`, `/top-traders`, etc.

**Coverage:** All OpenAPI REST paths are listed in `HYPEDEXER_REST_INDEXER_MOUNT` in `scripts/hypedexer-openapi-inventory.ts` and should show as **Implemented** in `docs/hypedexer_endpoints.inventory.md` except **`GET /ws`** (use `src/clients/hypedexer/websocket/`). **`/indexer/vaults/*`** is the HypeDexer vault indexer; do not confuse with Hyperliquid **`/market/vaults`**. **`/indexer/builders/*`** mirrors OpenAPI builders; the **`/builders`** app route uses the Redis-backed poller **`HLIndexerBuildersClient`** in `rest/builders/builders-list-poller.client.ts` (GET **`/builders/list`** upstream).

### Redis and polling

- Conventions: `src/constants/hypedexer.cache.ts` (channels, lock names, suggested TTLs).
- **Do not** add polling for heavy history endpoints (`/fills/`, etc.); use **on-demand** + optional short TTL for small hot keys (e.g. counts).
- When adding pollers: **one** `publish` per batch refresh, **`withDistributedLock`** across instances (same pattern as builders).

### Checklist per new endpoint

1. Types (`src/types/` or `types/hypedexer/…`)
2. Zod query/path schema (`src/schemas/…`)
3. Client method (`BaseApiService` + circuit breaker + rate limiter)
4. Thin service (cache only if justified)
5. Route + `marketRateLimiter` + `validateRequest`
6. `ClientInitializerService` **only** if `startPolling` or global lifecycle is required
