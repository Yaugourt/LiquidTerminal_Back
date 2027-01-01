# Releasing the rebuilt sections

What to do, in which order, to bring `integration/2026-12-24` to production, and how to go back. Written on 31 December 2026 and brought up to date on 1 January 2027 from the code of both repositories: back `eea94c1a`, front `0392b101`, against `main` (back `ecf7e88a`, front `521a5930`).

> **Nothing below is done before the owner says go.** Every step is a description of what the release would be, not an order. What the back may spend a day at the data provider is the owner's decision too: part 3 gives each read, its price and its switch, and no default is changed by this document.

Pull requests added to the branch after that date can add a migration or a variable: run the two commands of "Bring this document up to date" before the release.

## The short version, once the owner has said go

1. Choose what the back may spend (part 3), set the switches, and set `GOSSIP_WINNER_KEY_SECRET`.
2. Apply the Content migration by hand (nothing else does it).
3. Release the back. Its pre-deploy step applies the Historical migrations.
4. Check the back (list below), and leave it running while it catches up: the histories of Perpetuals take about 3 h at best, the whole of it 9 to 11 h from an empty base (part 5).
5. Release the front. Every section stays in `preview`: built, reachable at its address, announced nowhere.
6. Open the sections one at a time.

The new front needs routes that only the new back has, so the back always goes first: on the previous back, the gossip auction panels of Priority fees say "not read". No route the front online today can call was removed from the back (route lists compared on 31 December), but that front has not been tried on the new back: look at a few of its pages between steps 3 and 5.

## 1. Before

- **Railway, pre-deploy command**: it should be `npm run prisma:migrate:predeploy` (Core, then Historical). It leaves out Content and Telegram. Not checked from the repository: look at it in the service's settings.
- **Databases**: take a backup of Historical and Content.
- **Redis**: `maxmemory` set, with `volatile-ttl` or `volatile-lru` (`docs/DATABASE_ARCHITECTURE.md`, "Redis memory"). The new sections keep more copies than today, and the Spot trades alone write up to about 1.15 GB a day.
- **Vercel**: a merge made from an account without the right to deploy in the team is refused. The merge on the front has to come from an account that can deploy.

## 2. Migrations

### Content: by hand, before the back

| Migration | What it does |
|---|---|
| `20261218120000_add_public_good_rejection_reason` | adds the empty column `rejectionReason` to `public_goods` |

`npm run prisma:migrate:content`, with `CONTENT_DATABASE_URL` pointing at production. The back online today does not read the column, so it can go days ahead. Without it, the new back asks for a column that does not exist and every read of the public goods fails.

### Historical: applied by the pre-deploy step, in this order

| Migration | What it does | Read by |
|---|---|---|
| `20261208120000_perp_market_hourly` | new table | Perpetuals (open interest, funding), HIP-3 history |
| `20261208140000_positioning_coin_hourly` | new table; column `cohort` on `positioning_snapshots` | Positioning |
| `20261209100000_perp_liquidity_hourly` | new table | Liquidity |
| `20261210100000_perp_market_events` | new table | page of one perp market |
| `20261211100000_hip3_dex_event` | new table | HIP-3 |
| `20261221150000_builder_growth_reread_late_files` | **changes rows**: every builder is read again from 2 November | Builder codes |
| `20261222100000_hype_fund_day` | new table | HYPE Buybacks |
| `20261222110000_stable_reserve_day` | new table | Stablecoins, Reserve yield |
| `20261223140000_validator_register_day` | new table | Validators |
| `20261229100000_hourly_spot_books_hip4_mids` | two new tables | kept for charts to come |
| `20261229160000_priority_payers_validator_stakes` | two new tables | Priority fees, Validators |
| `20261229200000_chart_history` | seven new tables | gossip auctions, USDC flows, unstaking queue, and charts to come |

Eleven of the twelve only add. The other one moves a cursor back so that the daily files Hyperliquid published late are read again: the days are written over, one row a builder and a day, and nothing is deleted.

Core and Telegram have no migration. Their schema files list fewer tables than the databases hold: **never write a migration for them without `--create-only`**, or it will contain `DROP TABLE` (`docs/DATABASE_ARCHITECTURE.md`, "Tables left in the databases").

## 3. Variables

No new variable is required to start: every one has a default. The whole list, each with its cost, is in `.env.example`.

### To set before the release

`GOSSIP_WINNER_KEY_SECRET`: 24 characters at least (`openssl rand -hex 32`), on the server only. The API names the winner of a gossip auction by a masked address and a key made with this secret. Unset, a random secret is drawn at each start: nothing breaks, but the keys change at every restart, so a winner is no longer recognised from one day to the next. Changing it later has the same effect once.

### Off by default, because they are paid or not measured

Only the word `true` turns one on. Each is the owner's decision.

| Variable | What it buys | Cost in HypeDexer credits, computed unless it says measured |
|---|---|---|
| `PERPS_FUNDING_PAID_ENABLED` | the funding rate really paid each hour | about 12,900 a day, and 30,000 of Hyperliquid's weight a day |
| `PERPS_ORDER_FLOW_DAILY_PNL_ENABLED` | the daily result over 10 days | 362 a read, one every 6 h |
| `PERPS_LIQUIDITY_COST_EXTENDED_ENABLED` | the order cost of 40 more markets | up to 11,520 a day, only while the tab is open |
| `PERPS_MARKET_CLOSED_ENABLED` | closed trades of each market | about 13,100 a day |
| `PRIORITY_FEES_LEADERBOARD_ENABLED` | the 100 largest payers of priority fees over 24 hours and 7 days, which the online page `/explorer/priority-fees` shows today | 4,608 a day, only while the page is open |
| `PRIORITY_FEES_PAYERS_DAILY_ENABLED` | the 100 largest payers of each day | 12 a day at most |
| `PM_RATIO_ENABLED` | the margin ratio of the 100 largest borrowers | about 28,800 a day |
| `PM_FUNDING_VS_LOAN_ENABLED` | HYPE's funding against the cost of a loan | 15 once, then 3 a day |
| `VAULTS_HLP_DAILY_ENABLED` | the follower counts of HLP | 11 once, then 3 a day |
| `HYPE_BUYBACKS_HISTORY_ENABLED` | the fund's buys before our own record | 47,000 to 53,000 once, stops at 55,000 |

### On by default: what is paid with nobody on the site

Every read of the data provider that `main` does not make and that runs when its variable is not set. Credits a day; "expected" is an ordinary day, "at most" the highest the cadence allows with the provider answering. **Measured** is the price of one call, read in the `X-Credit-Cost` header; the day is always computed from the cadence. Nothing here was checked on a bill.

| Read (budget row) | Expected | At most | Price of a call | What turns it off | What the visitor loses |
|---|---|---|---|---|---|
| Order books of Liquidity (BU-HD-48) | **174,312** | 192,672 | 3, measured | `PERPS_LIQUIDITY_SOURCE=hyperliquid` | nothing while Hyperliquid's weight has room: see "The Liquidity books" below |
| | | | | `PERPS_LIQUIDITY_ALL_MARKETS_ENABLED=false` (112,536 left) | the 316 markets outside the 48 largest: no spread, depth or history, and the page says so |
| | | | | `PERPS_LIQUIDITY_ENABLED=false` | the whole Liquidity tab, and its hourly record |
| Validators, every 10 s (BU-HD-49) | **51,840** | 51,840 | 6, measured | `VALIDATORS_SOURCE=hyperliquid` | nothing on the page: read every 10 s, every 30 s when the weight is short. Costs 120 of Hyperliquid's weight a minute |
| Native volume of the Positioning cohort (BU-HD-51) | **28,800** | 28,800 | 12 at most, computed | `PERPS_POSITIONING_NATIVE_FILTER_ENABLED=false` | no figure disappears, but wallets that hold nothing native come back in the cohort (26 of 80 on 15 December), so its figures rest on fewer positions |
| Price lines of the Perpetuals Overview (BU-HD-33) | **15,504** | 18,240 | 19, measured | `PERPS_SERIES_ENABLED=false` | the 7 day lines and the 7 day change, and the 7 day funding lines, which are free |
| Open interest caps (BU-HD-34) | **3,600** | 3,600 | 2 to 4, measured | `PERPS_REFERENCE_ENABLED=false` | the caps, the markets at their cap, the categories of HIP-3 markets; also stops the DEX limits below |
| HIP-4 trades after a lost connection (BU-HD-60) | a few hundred | 3,168 | 22, computed | `HIP4_FILLS_FEED_ENABLED=false` | the last trade of each outcome, the list of trades and the fees of the day, most of which come from a free stream |
| HIP-4 activity by day and hour (BU-HD-62) | **2,352** | 2,352 | 24 and 74, computed | `HIP4_ANALYTICS_ENABLED=false` | the day and hour series of the Activity tab |
| HIP-3 deploy auction (BU-HD-47) | **2,164** | 2,164 | 3, measured | `HIP3_AUCTION_SOURCE=hyperliquid` | nothing; 10 of weight a minute |
| Closed trades of Order flow, and trades after a lost connection (BU-HD-39) | **1,728** | 8,064 | 3 and 22, computed | `PERPS_ORDER_FLOW_ENABLED=false` | the whole Order flow tab |
| HIP-3 DEX registry (BU-HD-46) | **1,368** | 1,368 | 3, measured | `HIP3_REGISTRY_SOURCE=hyperliquid` | nothing; 6.3 of weight a minute |
| Spot volumes by day (BU-HD-67) | **1,050** | 1,050 | 3, computed | `SPOT_DAILY_VOLUMES_ENABLED=false` | the volume by day |
| Limits of the HIP-3 DEXes (BU-HD-42) | **648** | 648 | 3, measured | `PERPS_OI_LIMITS_ENABLED=false` | the limits block of Open interest |
| Market order cost, 8 markets (BU-HD-35) | **576** | 2,304, Overview open all day | 3, measured | `PERPS_ORDER_COST_ENABLED=false` | the cost of a market order |
| HIP-4 settlements (BU-HD-63) | **168** | 1,608 | 7, computed | `HIP4_SETTLEMENTS_ENABLED=false` | the Settled tab; what settles meanwhile is lost after a day |
| Past HIP-3 auctions (BU-HD-43) | **56** | 130 | 12, computed | `HIP3_AUCTION_HISTORY_ENABLED=false` | the list of past auctions |
| **Total** | **about 284,000 to 287,000** | **about 318,000** | | | |

The expected total counts the HIP-4 trades at 0 to 3,168. The maximum leaves out a provider that answers with nothing usable (HIP-4 activity would then cost up to 14,100), and whether a failed call is billed is not known.

**How the total falls**, from about 287,000: the Liquidity books on Hyperliquid, about 113,000; the validators too, about 61,000; the cohort filter off as well, about 32,000.

### The Liquidity books

`PERPS_LIQUIDITY_SOURCE=hyperliquid` costs 0 credit and reads the same books, at the same pace, with the same bands. What changes is Hyperliquid's weight (1,200 a minute for the IP; our loops stop over 800):

- **About 81 more a minute on average, 120 for about 14 minutes at the start of each hour**, when the 316 smaller markets are due together.
- **On paper the worst minute goes from 897 to about 1,017**: over the rule of 900 of `docs/DATA_BUDGET.md`, still under 1,200. With the validators on Hyperliquid too, about 1,150.
- **When the minute is over 800 the books wait, and so does every other loop.** A market of the 48 largest is marked stale after 10 minutes without a read, another after 2 hours. The hour of a market not read has no row in the history, and no source gives it back.
- **With the provider down it is heavier than the default**, which then reads only the 48 largest, 60 a minute at most: this setting goes on reading all of them.

With `PERPS_LIQUIDITY_ALL_MARKETS_ENABLED=false` beside it, the cost is 0 credit and about 52 of weight a minute, for the 48 largest markets only.

**Is a book billed by its levels?** The header said 3 for every book tried on 8 December 2026 (exact and aggregated, two markets, 20 levels a side). Billed by the row, 40 levels would be 6, and the day 348,624. It was never compared with a bill. The provider also sends the balance of the key with each answer (`X-Credit-Balance`): comparing its fall over the first hours with the sum of the costs settles it, for every row above at once.

### Paid once, at the first start

| Read | Credits | What turns it off |
|---|---|---|
| Open interest of the last 8 days (BU-HD-50) | 3,285 at most | `PERPS_OI_FILL_ENABLED=false` |
| Spot volumes of the last 60 days (BU-HD-66) | about 3,150 | `SPOT_DAILY_VOLUMES_ENABLED=false` |
| Funding of the last 14 days, native markets (BU-HD-50) | 537; 6,444 if billed by the row | `PERPS_FUNDING_FILL_ENABLED=false`, or `PERPS_FUNDING_FILL_SOURCE=hyperliquid` for 0 credit |
| Past HIP-4 settlements (BU-HD-64) | about 340, 1,760 at most | `HIP4_SETTLEMENTS_ENABLED=false` |
| Last trade of the large HIP-4 outcomes (BU-HD-61) | 135, 300 at most; again at a start without the Redis copy | `HIP4_LAST_TRADE_SEED_ENABLED=false` |
| **Total** | **about 7,450** | |

### Paid only while a page is open

One copy serves every visitor: the cost follows the hours a page is open, not the number of people on it.

| Read | If open all day | Ceiling | What turns it off |
|---|---|---|---|
| TWAP orders of Perpetuals and Spot Order flow (BU-HD-36) | 0 while the TWAP board of the dashboard is open, which already reads them; about 1,050,000 if these pages were the only ones | none of its own | `PERPS_TWAP_ENABLED=false` |
| Candles of a HIP-4 market (BU-HD-68) | about 2,200 a market | **100,000 a day**, all markets | `HIP4_CANDLES_ENABLED=false`, or `HIP4_CANDLES_RELAY_CREDITS_PER_DAY` |
| Candles of a Spot token (BU-HD-70) | about 2,600 a pair | **100,000 a day**, all pairs | `SPOT_CANDLES_ENABLED=false`, or `SPOT_CANDLES_RELAY_CREDITS_PER_DAY` |
| Builder codes, Overview (BU-HD-54) | about 56,600 | its cadence, 55 s | `BUILDER_CODES_ENABLED=false` |
| Builder codes, the Builders list (BU-HD-55) | about 18,900 for each window and sort | 16 pairs, about 302,000 | the same |
| Builder codes, one builder (BU-HD-52) | about 9,400 for each address and window | **none**: it grows with the builders looked at | the same |
| Traders, the rankings (BK-R-87, BK-R-88) | about 24,200 with every ranking open | its cadence, 5 min | `TRADERS_ENABLED=false` |
| Priority fees (BU-HD-65) | about 14,700 (19,300 with `PRIORITY_FEES_LEADERBOARD_ENABLED=true`), and about 612 for an empty copy | its cadences | `PRIORITY_FEES_ENABLED=false` |
| Positioning, the rankings (BU-HD-38) | 6,768 with all seven open | the same | `PERPS_POSITIONING_LEADERBOARD_ENABLED=false`, `PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED=false` |
| Top traders of a HIP-3 DEX (BU-HD-45) | 72 a DEX | 360 with today's ten DEXes | `HIP3_TRADERS_ENABLED=false` |
| Spot order books, only for a pair Hyperliquid fails on (BU-HD-69), page open or not | 0 | **4,998 a day** | `SPOT_BOOKS_ENABLED=false` |

Computed from the cadences and the provider's pricing rule (2 a call and 1 for 10 rows), not measured, except the top traders of a DEX.

### Already paid by `main`

For comparison, and not changed by this release (`docs/DATA_BUDGET.md`, 4.2): about **2,560,000 credits a day** with nobody on the site.

| Read | Credits a day | Switch |
|---|---|---|
| Elysium (BU-HD-07) | about 1,100,000 | `ELYSIUM_INGEST_ENABLED=false` |
| Portfolio margin scan (BU-HD-08) | about 620,000 | `PM_SCAN_ENABLED=false` |
| Positions of the cohort (BU-HD-28) | about 345,600 | none |
| Builders list (BU-HD-01) | about 208,800 | none |
| Active users, top traders, metrics, liquidations (BU-HD-02 to 05) | about 111,400 | none |
| Spot bridge reserves (BU-HD-30) | about 69,000 | none |
| Spot deploy auction (BU-HD-29) | about 51,800 | none |
| HIP-3 markets (BU-HD-32) | about 46,100 | `HIP3_UNIVERSE_ENABLED=false` |
| Reserve yield and market names (BU-HD-31) | about 5,800 | none |

Two more depend on events: the closed trades feed of the Telegram wallet alerts (121,000 to 190,000, only with such an alert) and the live TWAP orders (about 1,600 at each connection).

One more setting, free: `HL_WEIGHT_CAP` (1,000 by default) is the most weight a minute this process asks of Hyperliquid, whose limit is 1,200 per IP.

### One switch a section

`false`, then a restart, makes the routes of the section answer 503 before anything is read: `HIP3_ENABLED`, `HIP4_ENABLED`, `SPOT_ENABLED`, `HYPE_ENABLED`, `STABLE_ENABLED`, `VAULTS_ENABLED`, `VALIDATORS_ENABLED`, `TRADERS_ENABLED`, `BUILDER_CODES_ENABLED`, `PROJECTS_ENABLED`, `PRIORITY_FEES_ENABLED`, `DAT_ENABLED`. Perpetuals has one a tab (`PERPS_OI_ENABLED`, `PERPS_FUNDING_ENABLED`, `PERPS_LIQUIDATIONS_ENABLED`, `PERPS_POSITIONING_ENABLED`, `PERPS_ORDER_FLOW_ENABLED`, `PERPS_LIQUIDITY_ENABLED`, `PERPS_MARKET_PAGE_ENABLED`). Portfolio margin has none.

The front adds no variable.

## 4. What records nothing until the back is released

These figures exist only from the day the back runs. Each day of waiting is a day no source can give back.

- supply of HYPE in its parts, holders of HYPE, unstaking queue, totals of the vaults
- USDC of the reserve, register of the validators
- what each gossip auction burned, order books of Spot, mid prices of HIP-4
- perp volumes and order books by the hour, and the positioning of each market

Filled again for the past at the first start: 14 days of funding and 8 days of open interest. The buys of the Assistance Fund go back about 17 days for free, and no further.

So for some weeks several panels will say that their history is being recorded. That is expected. Known examples: the unstaking queue draws from 7 kept days, the hourly USDC flows from 48 hours, "When is the book thin" from 120 hours, and a full 30 days of it takes 30 days.

## 5. Checks after the back

1. `GET /api/health`: a small uptime means that the new image runs. `GET /api/health/ready`: 200.
2. One route a section, each 200 with `"success":true`:

   ```bash
   for path in perps/overview perps/oi perps/funding perps/liquidity hip3/overview hip3/share hip4/overview hip4/markets \
     spot/overview spot/markets hype/overview hype/supply stablecoins/overview stablecoins/flows/history vaults/overview \
     validators/overview validators/queue/history traders/overview traders/days builder-codes/overview projects/overview \
     priority-fees/overview priority-fees/gossip/daily portfolio-margin/overview dat/overview publicgoods; do
     printf '%s %s\n' "$(curl -s -o /dev/null -w '%{http_code}' "$API/$path")" "$path"
   done
   ```

   A 503 in the first minutes is a copy not read yet: ask again five minutes later. `hip3/share`, `stablecoins/flows/history` and `validators/queue/history` stay unavailable until their first day or hour is stored.
3. One hour later, rows arrive in the tables (Historical database):

   ```sql
   SELECT 'perp_market_hourly', count(*), max(hour_start) FROM perp_market_hourly
   UNION ALL SELECT 'perp_liquidity_hourly', count(*), max(hour_start) FROM perp_liquidity_hourly
   UNION ALL SELECT 'spot_book_hourly', count(*), max(hour_start) FROM spot_book_hourly
   UNION ALL SELECT 'hip4_mid_hourly', count(*), max(hour_start) FROM hip4_mid_hourly;
   ```

4. In the logs: no Hyperliquid 429, no failed migration, and the weight of a minute under 1,000. **The catch-up after the start is long, and gives way to the live reads.** From an empty base, simulated with the provider up and nobody on the site: the lines of the Overview 6 minutes, the vaults 28 minutes, the days of the Assistance Fund 2 h, the validators 5 h 20, the funding of the past 9 h (about 3 h at best); 9 to 11 h in all. With pages open and the provider down it is slower, the validators most of all: no staker read in 45 minutes. **Do not restart during that time without a reason**: what is stored stays, and the rest goes on from there.
5. **Watch the validators**: the blocks of `validators/stakers` and `validators/flows` that stay unavailable after a day mean that their readings find no room.
6. The next day: one row a day in `hype_supply_day`, `hype_holder_day`, `validator_queue_day`, `vault_total_day`, `stable_reserve_day` and `validator_register_day`. Compare the credits spent with the tables of part 3, and the fall of the balance with the sum of the costs.
7. After five days: open "When is the book thin" (Perpetuals, Liquidity). It draws from 120 hours of record and **was never seen on real data**: check its hours and its figures by hand before the section opens.

## 6. Opening the sections (front)

A section opens with one word, `preview` to `v2`, in `src/lib/section-status.json` of the front, in a pull request of its own. That puts it in the menu, the sitemap and `llms.txt`, and sends its old addresses to the new ones with a temporary redirect (307).

Before each one: its page on real data, on a computer and on a phone, in Screen and Report, and `pnpm run check:section-switch`.

The old pages of Perpetuals, HIP-3, Spot and HIP-4 are removed by front #141 to #144, each only after its section is `v2` and nobody asks to go back.

## 7. Going back

| What is wrong | What to do | What stays |
|---|---|---|
| one section on the site | put `preview` back in `section-status.json` | nothing in the browsers: the redirects are temporary |
| the whole front | Vercel, promote the previous deployment | the permanent redirects of the HIP-4 documentation (`/hip4/home` to `/hip4/docs`) stay in the browsers that followed them |
| one part of the back | its switch to `false`, then a restart | the rows already stored |
| the whole back | Railway, redeploy the previous deployment, after the front has gone back | the new tables, which the previous image does not read |

No migration has to be undone: the previous back runs on the newer databases. Going back stops the records of part 4, so prefer the switch of one part.

If the back goes back alone while the new front is online, the rebuilt pages say that they cannot be read, and the previous pages go on working.

## 8. By hand, later, never needed for the release

| Command | Purpose | Cost |
|---|---|---|
| `npm run liquidations:lost-twins` | counts the liquidations lost by an old defect, read only | 0 |
| `npm run liquidations:reread -- --from=... --to=...` | reads them again, 7 days at most a run; **the dry run spends the credits too** | credits by page, 400 pages at most |
| `npm run validators:backfill` | the stakes of the past; prints the price first | 2,190 credits for a year, with `--apply --max-credits` |
| `npm run db:left-tables` | counts the rows of the tables nobody reads any more, read only | 0 |

## Bring this document up to date

```bash
git diff --name-only origin/main...origin/integration/2026-12-24 -- 'prisma*/migrations/*'
git diff origin/main...origin/integration/2026-12-24 -- .env.example
```
