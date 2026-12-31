# Releasing the rebuilt sections

What to do, in which order, to bring `integration/2026-12-24` to production, and how to go back. Written on 31 December 2026 from the code of both repositories: back `aeb0fe09`, front `2affbe4f`, against `main` (back `ecf7e88a`, front `521a5930`). Merging and releasing are the owner's decisions; this document takes none of them.

Pull requests added to the branch after that date can add a migration or a variable: run the two commands of "Bring this document up to date" before the release.

## The short version

1. Apply the Content migration by hand (nothing else does it).
2. Release the back. Its pre-deploy step applies the Historical migrations.
3. Check the back (list below), and leave it running until the first fills are over, about 3 h 15 min.
4. Release the front. Every section stays in `preview`: built, reachable at its address, announced nowhere.
5. Open the sections one at a time.

The new front needs routes that only the new back has, so the back always goes first. No route the front online today can call was removed from the back (route lists compared on 31 December), but that front has not been tried on the new back: look at a few of its pages between steps 2 and 4.

## 1. Before

- **The production back answers 404 on every route since before 14 December.** The service has to run again before anything below can be checked (looked at again on 31 December: still 404).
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

No new variable is required: every one has a default. The whole list, each with its cost, is in `.env.example`.

### Off by default, because they are paid or not measured

Only the word `true` turns one on. Each is the owner's decision.

| Variable | What it buys | Cost in HypeDexer credits, computed unless it says measured |
|---|---|---|
| `PERPS_FUNDING_PAID_ENABLED` | the funding rate really paid each hour | about 12,900 a day, and 30,000 of Hyperliquid's weight a day |
| `PERPS_ORDER_FLOW_DAILY_PNL_ENABLED` | the daily result over 10 days | 362 a read, one every 6 h |
| `PERPS_LIQUIDITY_COST_EXTENDED_ENABLED` | the order cost of 40 more markets | up to 11,520 a day, only while the tab is open |
| `PERPS_MARKET_CLOSED_ENABLED` | closed trades of each market | about 13,100 a day |
| `PRIORITY_FEES_PAYERS_DAILY_ENABLED` | the 100 largest payers of each day | 12 a day at most |
| `PM_RATIO_ENABLED` | the margin ratio of the 100 largest borrowers | about 28,800 a day |
| `PM_FUNDING_VS_LOAN_ENABLED` | HYPE's funding against the cost of a loan | 15 once, then 3 a day |
| `VAULTS_HLP_DAILY_ENABLED` | the follower counts of HLP | 11 once, then 3 a day |
| `HYPE_BUYBACKS_HISTORY_ENABLED` | the fund's buys before our own record | 47,000 to 53,000 once, stops at 55,000 |

### On by default, and worth knowing before the first bill

| Variable | Default | What it spends |
|---|---|---|
| `PERPS_LIQUIDITY_SOURCE` | `relay` | **about 174,000 credits a day**, by far the largest new spend. `hyperliquid` costs no credit and about 81 of Hyperliquid's weight a minute |
| `PERPS_SERIES_ENABLED` | on | about 15,500 credits a day |
| `PERPS_REFERENCE_ENABLED` | on | about 3,600 credits a day |
| `HIP4_FILLS_FEED_ENABLED` | on | at most 3,168 credits a day |
| `HIP4_ANALYTICS_ENABLED` | on | about 2,352 credits a day |
| `HIP3_AUCTION_SOURCE`, `HIP3_REGISTRY_SOURCE` | `relay` | about 2,164 and 1,368 credits a day |
| `SPOT_DAILY_VOLUMES_ENABLED` | on | 3,150 credits once, then about 1,050 a day |
| `HIP4_CANDLES_RELAY_CREDITS_PER_DAY`, `SPOT_CANDLES_RELAY_CREDITS_PER_DAY` | 100,000 each | a ceiling, spent only while pages are open |
| `HL_WEIGHT_CAP` | 1,000 | the most weight a minute this process asks of Hyperliquid (its limit is 1,200 per IP) |

One spend at the first start: about 3,820 credits at most for the past funding and open interest, the 3,150 of the Spot volumes and about 340 for the HIP-4 results. The full arithmetic is in `docs/DATA_BUDGET.md`, 4.1 and 4.2.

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

4. In the logs: no Hyperliquid 429, no failed migration, and the weight of a minute under 1,000. The first 3 h 8 min are the heaviest, while the funding of the past is read. **Do not restart during that time without a reason**: nothing is lost, but the rest is read again from where the table stops.
5. The next day: one row a day in `hype_supply_day`, `hype_holder_day`, `validator_queue_day`, `vault_total_day`, `stable_reserve_day` and `validator_register_day`. Compare the credits spent with the table above.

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
git diff --name-only origin/main...origin/integration/2026-12-24 -- 'prisma*/migrations' 'prisma/migrations'
git diff origin/main...origin/integration/2026-12-24 -- .env.example
```
