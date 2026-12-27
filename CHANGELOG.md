# Changelog

What changed for the people who use Liquid Terminal or its API, in plain words, newest first.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). There are no version numbers: `main` is deployed to production, so a section is the date a change reached `main`.

How to use it: every pull request whose change is visible to a user adds one line under `[Unreleased]`, in the right group (Added, Changed, Fixed, Removed, Security). While there, it moves the lines of pull requests already merged under the date of their merge.

## [Unreleased]

### Fixed

- The holders of a spot token asked by its name are its own: `PUMP` opens the list of PUMP, not the one of UPUMP which the site also shows as PUMP. Before, the answer depended on which of the two had traded more.
- The title of a HIP-4 price market writes its strike in full ("ETH above 1,484.8"): from 1,000 up it was rounded to the unit, which misstated the condition of the market. This holds for the new `/hip4/*` answers and for the `/indexer/hip4/*` ones.
- The liquidation figures (stats, top, per coin, charts) no longer count about 13 rows dated years in the future: they sat in every window, even the last hour, and the routes disagreed with one another. The totals change accordingly. The mark price of such rows is repaired too.

### Changed

- The HIP-3 registry and auction and the Perpetuals Liquidity books are now read through the data provider first, and from Hyperliquid only when the provider fails, which keeps their load off Hyperliquid's 1,200 request weight a minute (the answers' `source` says which one gave a figure; `HIP3_REGISTRY_SOURCE`, `HIP3_AUCTION_SOURCE` and `PERPS_LIQUIDITY_SOURCE=hyperliquid` restore the former behaviour). With the provider down, the Liquidity books of the 48 largest markets keep coming from Hyperliquid at a bounded pace and the others go stale.

### Added

- The API gives the Spot Order flow tab (`/spot/order-flow`): the running spot TWAP orders with what is left to execute (an estimate), to buy and to sell, pair by pair and against each pair's 24 hour volume, what became of the orders of the last 24 hours with why some ended in error, the trades of $10,000, $50,000 and $100,000 and more of 24 hours, and the latest trades of the 8 busiest pairs.
- The API gives the Spot Launches tab (`/spot/launches`): the deploy auction and its next slot, the past slots, what deploys paid, month by month and by price band, what became of the tokens sold, those with no pair yet, every past sale with its token and, when the deploy actions are held, how many purchases were refused and why.
- The API gives the page of one spot token (`/spot/token/:index` and its `/candles`): price, pairs with their spread, depth and cost, the pairs it is the quote of, the latest trades of each pair, supply, deployer and deploy cost, and its perpetual with the gap to it when the two prices are within 5 %.
- The API gives the Spot Tokens tab (`/spot/tokens`): every spot token with its 24 hour volume, price, circulating supply, market cap only when the supply can be checked (else the reason), deployer and deploy date, the largest holder of those whose list is read, the bridged assets, the ten busiest deployers and what the market caps stand on. Holder lists are now read for every token from $10,000 of volume that needs one, 40 at most.
- The API gives the Spot Markets tab (`/spot/markets`): every spot pair with its price, 24 hour change, volume and share (or why one is missing), the volume by day of the whole market with the largest pairs apart, the pairs by size of volume, and for the 30 most traded pairs the spread, the depth within 10 basis points of the mid and the cost of a $10,000 order, from order books read every 5 minutes (`SPOT_BOOKS_ENABLED`).
- The Spot Overview and Tokens tabs now name the deployer, the deploy date and the gas of the tokens Hyperliquid gives no details for, read from the past sale of their deploy slot (28 bridged tokens on 26 December, not 25; 523 tokens with a deployer, not 366).
- The API gives the figures of the Spot Overview in one answer (`/spot/overview`), one block per panel: the volume of 24 hours and where it sits, the spot fees, the volume by day over 60 days, the movers above a minimum volume, the ten most traded tokens with a market cap only when the supply can be checked (else the reason), the quote tokens, the bridged tokens, the latest deploys and the slot of the deploy auction.
- The API gives the HIP-4 Settled tab (`/hip4/settled`): what each outcome was settled to (one line per outcome, never a question's unnamed fallback), how many by day, by category, by deployer and by the price given, the markets past their closing time still waiting, and the list filtered, sorted and searched a page at a time. For the recurring markets the time of settlement is HypeDexer's, and the median delay after closing is counted on those alone; for every other market Hyperliquid gives a result without a time, so the line says when the market was seen gone and how far off that can be. Markets that left before the API started following them are not there, except the recurring ones; intervals it could not follow are listed (`HIP4_ENABLED`, `HIP4_SETTLEMENTS_ENABLED`).
- The API gives the HIP-4 Activity tab (`/hip4/activity` and `/hip4/activity/history`): the last complete day and the 30 days behind it (fills, USDC paid by buyers, fees, users), where the contracts of the last 24 hours are by category and by deployer, the most traded markets, the trades of the last 24 hours by size (counted on the live stream, saying how much of the day it covers), every day since May with the days where fills stepped up without the money following, and the mean of each hour of the day over 28 and 7 days. The daily and hourly series come from HypeDexer, read once an hour (`HIP4_ENABLED`, `HIP4_ANALYTICS_ENABLED`).
- The API gives the HIP-4 Markets tab (`/hip4/markets`): the figures of the open markets, when they close over the next 14 days, those awaiting their result, and the list filtered by category, deployer, state, closing time and title, sorted by contracts, collateral, closing time or title, a page at a time with the count of markets behind each filter. A price is the last trade; spreads, sizes and implied probabilities are not shown, and the answer says so, until the order books are read (`HIP4_ENABLED`).
- The API gives the latest HIP-4 fills (`/hip4/fills`), read from the live stream and filtered by market, deployer and size: each line with its market, its deployer (from Hyperliquid's own list, never from the label on the fill), its price, size, fee, wallet and trade id, with the time from which the list is complete and any interval the stream missed. The deployer pages now give each market the last price traded on its leading outcome, or say why there is none.
- The API gives the HIP-4 Deployers tab (`/hip4/deployers`) and the page of each deployer (`/hip4/deployers/:venue`, a name of Hyperliquid's registry or `protocol`, in any case): per deployer its open markets and outcomes, the contracts traded in 24 hours, the USDC locked, its share of the section, the addresses it delegated to and which permissions each holds, and the fee scales written on its markets with what each means for a fee. A deployer with no open market answers with real zeros, `protocol` answers without an address, and an unknown name answers 404. The amounts of fees and the results held are not read yet: their blocks say so instead of showing a figure. No new read: the answers use the market list the Overview already reads (`HIP4_ENABLED`).
- The API gives the figures of the HIP-4 Overview in one answer (`/hip4/overview`), one block per panel: the number of open markets and outcomes, the contracts traded in 24 hours, the USDC locked, when markets close, the ten most traded markets and the ten with the most collateral, the split by category and by deployer, and the next closings. A market's deployer comes from Hyperliquid's own list of deployers, never from the label on a fill, which differs on some. The blocks that need later data (activity, biggest moves, latest results) say so instead of showing a figure. A new loop reads Hyperliquid's market list once a minute, which the existing HIP-4 pages now reuse (`HIP4_ENABLED`, `HIP4_MARKETS_ENABLED`).
- The API gives the journal of the HIP-3 section (`/hip3/events?dex=&kind=`): what changed in a DEX (listed, halted, resumed, fee scale, growth mode, who holds each role, the open interest cap, a stake under the required line or a withdrawal queued) and the market changes of its HIP-3 markets, newest first, each with the value before and after and the minute the change was first seen. A change is written only after it has held 10 minutes, and the journal starts empty, so what happened before it began is not in it; if a source is missing it says so instead of reporting a change. The Overview and the DEX page now give the date a DEX was halted (`haltedSince`) only when the journal saw the halt, otherwise null with the reason, never a guess. No outside call; off with `HIP3_EVENTS_ENABLED=false`.
- The API gives the top traders of each HIP-3 DEX (`/hip3/dexs/:dex/traders`): the ten best by volume with their address, volume, fees, number of trades and realized result, as the data provider ranks them over a rolling window it does not size (so never "all time"). The zero address, which the provider lists as a trader on several DEXs, is kept and flagged so that a page does not link it to a wallet; a halted DEX has a ranking too; a DEX nobody trades on answers an empty list, never made-up rows. A DEX is read once an hour (every 6 hours when halted) and only while its page is open, 3 credits a read, so nothing is spent when nobody looks. Off with `HIP3_TRADERS_ENABLED=false` (the answer then says so).
- The API gives the history of the HIP-3 section and of each DEX (`/hip3/history?range=7d|30d|90d|all` and `/hip3/dexs/:dex/history`): per UTC day, the volume, the open interest and the number of markets, with the figures over the complete days (total, daily mean, last day, peak day, last 7 days against the 7 before), read from our own hourly table with no call to Hyperliquid or the data provider. A day is read at the last hour of it (its volume is the market's rolling 24 h volume at that moment, never a sum of hours); a day with no row is empty, not 0, and the days before the table started are not counted missing; today is flagged incomplete. The Overview's `history` block and the sparkline of each DEX in `byDex` are filled from the same 30-day view. The history shows nothing in production until the Perpetuals hourly table has been written for a day.
- The API gives the HIP-3 DEXs tab and the page of each DEX. `/hip3/dexs` lists every DEX, active or halted, with its volume, open interest, fees, collateral, cap and net deposit, the growth-mode split, the addresses that serve several DEXs and the stake of each deployer. `/hip3/dexs/:dex` gives one DEX: identity, ribbon, caps, one row per listed market, the oracle gap, the settings (fee scale, funding, margin modes) and who holds each role; the code can be written in any case, an unknown one is a 404 and a halted DEX answers with its figures at 0. Each block says on its own when a source is missing, never with a made-up 0. Neither route calls an outside service.
- The API gives the HIP-3 deploy auction (`/hip3/auctions`): the auction in progress (its price in HYPE at the last read, its slot, what the next one starts at), the past auctions with what each cleared at and the figures over them, and the registrations by DEX and by failure cause for 30 days, 90 days or all; the Overview's `auction` block shows the same current auction. The price falls in a straight line to 500 HYPE over 31 hours, so the answer gives the four numbers a page needs to tick it, and says so when the source and the rule disagree. A slot that has just been taken or has expired is not guessed: it is reported as ended with its outcome unknown until the data indexer lists it. The past auctions can be switched off with `HIP3_AUCTION_HISTORY_ENABLED=false` without touching the current one.
- The API lists the HIP-3 deployers' registration attempts (`/hip3/registrations`): every market a deployer tried to register, registered or refused, newest first, with the refusal's text and its cause (the gas auction price, the deployer, the stake, the account, the name), filterable by status, DEX and window (30 days, 90 days, all), 50 to a page. The HIP-3 Overview answers its `registrations` block (the six latest registered markets and the counts) and gives each halted DEX its creation date. Read from the deploy feed every 5 minutes, off with `HIP3_ENABLED=false`.
- The API gives the figures of the HIP-3 Overview in one answer (`/hip3/overview`), one block per panel: the HIP-3 side next to the native markets (volume, open interest, shares, the data provider's fees), every DEX with its rank, collateral, growth-mode markets and fee scale, how far the live markets' mark prices sit from their oracle prices, and the halted DEXs, which show as halted with volume and open interest of 0 and not as missing figures. The volume history, the deploy auction and the latest registrations answer `unavailable` until they are built. It starts no call to Hyperliquid or the data provider. `HIP3_ENABLED=false` switches the section off (503).
- The API gives the market page its own liquidity and positioning without the whole list: `/perps/liquidity/market` (one market's spread, depth within 0.1 %, 0.5 % and 1 % on each side, its rank and the cost of an order, the same figures as its row in `/perps/liquidity`) and `/perps/positioning/market` (what the 80 best traders hold on one coin now, with its rank by exposure; a HIP-3 market says it is not covered). A market that does not exist answers 404.
- The Perpetuals Open interest tab can show how full each HIP-3 DEX is: `/perps/oi` fills its `limits` block (the DEX's total open interest cap, how much is used and what is left, the market caps added up, the transfer cap) once `PERPS_OI_LIMITS_ENABLED=true` starts the read, once an hour (3 credits a call, 648 a day for the 9 DEXes). It is off until the product owner turns it on; off, `limits` still says it is not read.
- The API gives the figures of the Perpetuals market page: `/perps/market/:id` (one market's row and rank, its large trades of the last hour or day, its TWAP orders, the journal of its changes: listings, delistings, leverage, isolated-only, reaching or leaving the open interest cap, and its closed trades summary, which is off until `PERPS_MARKET_CLOSED_ENABLED=true`) and `/perps/price/history` (its hourly mark price over 24 hours, 7 days or 30 days, with its gaps). The journal starts the day the change is deployed: a market with no event has had no change since then, and the answer says when the journal began.
- The API gives the figures of the Perpetuals Liquidity tab: `/perps/liquidity` (for each market the spread and the dollars resting within 0.1 %, 0.5 % and 1 % of the price on each side, ranked by depth, spread or the cost of a $100 K order, with the totals by DEX) and `/perps/liquidity/history` (one market's hourly depth, spread and order cost over 24 hours, 7 days or 30 days, with its gaps). Hyperliquid shows only 20 price levels a side, so on the busiest markets a depth beyond a few basis points is read from coarser books and is a lower bound, said so with its upper bound next to it; a side no book reaches is empty, never 0. The 48 largest markets are read every 5 minutes and the others every hour. The cost of an order for the 40 markets beyond the Overview's eight uses a paid source and is off until `PERPS_LIQUIDITY_COST_EXTENDED_ENABLED=true`: those rows say so.
- The API gives the figures of the Perpetuals Order flow tab (`/perps/order-flow`, for the last hour or day): the TWAP orders by status and the flow of the finished ones, the TWAP orders running now valued at the market price (exact when the live feed followed them, estimated and said so otherwise), the large trades ($100,000, $500,000 and $1,000,000 and up, by who took the liquidity and by liquidation where we know it, with the biggest and the newest), the closed trades summary and the daily result of the last 10 days (that one is off until its cost is measured). The large trades are kept in memory from the live feed, so right after a restart the window starts from when the feed came back, and the answer says so (`coverage`) instead of showing less as if it were all.
- The API gives the Perpetuals Positioning tab: `/perps/positioning` (what the 80 best traders hold, by coin and in total, with their share of each market's open interest, who they are, how the group changed, and its history over 24 h, 7 d or 30 d), `/perps/positioning/coin` (one coin by the hour), `/perps/positioning/leaderboard` (the provider's ranking of traders over 7 d, 30 d or all time, by result or by volume, with who is in the group) and `/perps/positioning/hip3-leaderboard`. The two rankings are computed only while someone looks at them. When the source is down the last copy is served as `stale`, not an error. The old `/top-traders/positioning` route no longer starts an 80-call refresh from a request: it serves the last copy of the loop, and answers 503 before the first one.
- The API gives the Perpetuals Funding tab's history: `/perps/funding/heat` (the hourly funding of the 60 markets with the most open interest on one shared time axis, over 7 or 14 days) and `/perps/funding/history` (one market's hourly funding over 7, 14, 30 or 90 days, with its gaps). Each hour is the paid rate when we hold it and the sampled rate otherwise, said per market (`paid`, `mixed`, `sampled`); an hour with neither is empty, never 0. Reading the paid rates from the data providers is off until `PERPS_FUNDING_PAID_ENABLED=true`, so for now the figures are the sampled rates.
- The API gives the figures of the Perpetuals Open interest tab: `/perps/oi` (the totals and shares, volume over open interest, the 1 h, 24 h and 7 d changes, the split by DEX and by category, how concentrated the open interest is, the biggest movers, the markets at their cap, every market) and `/perps/oi/history` (the hourly open interest of all, native or HIP-3 markets, or of one market, over 24 hours up to a year, with its gaps). A change we cannot compute yet is empty, never 0, and a young history says where it starts; the DEX limits are not read yet.
- The API gives the figures of the Perpetuals Funding tab (`/perps/funding`): the headline (who pays, the weighted average or median, the effect of the market that moves it), the highest and lowest rates, the dollars paid a day by longs and by shorts (an approximation, said as such), the same asset on several venues, the cuts by DEX and category, the markets that changed side, and each market's average rate over 24 hours, 7 days and 30 days. The averages and the changes of side come from our own hourly table and say what they are made of (`paid`, `sampled` or `mixed` rates) and how much of the window they cover; a figure with under 80 % of the window is empty, and a table that is still filling says so instead of showing zeros.
- The API gives the figures of the Perpetuals Liquidations tab (`/perps/liquidations`): totals, long and short, the market table, size classes, the largest events, the busiest minutes, a timeline and the state of the table, for the last hour, day, week or month, for all markets, the native ones or HIP-3. `/perps/liquidations/market` gives the same for one market. The `coin` filter of the historical liquidation routes now refuses a market that does not exist.
- The API lists every HIP-3 market in one answer: the data provider's figures (fees, trades, totals, halted or not) read every minute, with Hyperliquid's live price, funding, open interest and 24 h change in between.
- Each live HIP-3 market of that answer also carries its premium, its impact prices and its 24 h volume in the market's own unit.
- The API lists every tradable perpetual market, native and HIP-3, in one answer (`/perps/markets`): open interest in dollars, 24 h change, annual funding, premium, volume, with the time its figures were read and a status that says when a source is missing or old. It can be narrowed to some DEX or to a category.
- The API gives the figures of the Perpetuals Overview in one answer (`/perps/overview`), one block per panel: volume, open interest and market counts split between native and HIP-3, price moves, funding, the largest markets, the DEX and the last 24 hours of liquidations (long and short, with the events that have no side counted apart). Each block says when its data was read and whether it is whole, old or missing.
- The Overview compares its volume and its open interest with their own value 24 hours earlier, and gives the protocol's fees: the figure of the last 24 hours with its spot, perpetual and HIP-3 parts, and 30 daily points built from our own hourly readings (a day we have no reading for is named as missing, never counted as zero).
- The API gives the hourly price line of the markets the Overview lists, and the hourly funding of its funding lists, over the last 7 days (`/perps/series`): an hour with no figure is empty, a market with fewer than 24 figures is left out, and the answer may be kept for 5 minutes. The 7-day change of a market (`chg7d`) is now filled where its line exists, and empty for a market with less than 6 days of history.
- The Overview shows, for each HIP-3 market, how much of its open interest cap is used, and which markets are at their cap (`capUsd`, `capUsedPct`, `atCap`), the full name of each DEX, and a new block with the volume, open interest and weighted move of each category (stocks, indices, commodities and the rest). A market Hyperliquid lists in no category is counted as `other`, and the markets list can be narrowed with `?category=`.
- The Overview gives the cost of a market order of $10 K, $100 K and $1 M on the eight largest markets (spread, cost in basis points, how many minutes of the hour the order book was recorded), and the TWAPs of the last 24 hours: how many started, how many are running, the part that ended in error, and the order flow (bought, sold and net by market, from the TWAPs that finished or were stopped). TWAP figures count perpetual markets only. When the day holds more TWAPs than the source reads (6,000), the block says it covers only the newest hours and how many.

## 2026-11-26

### Added

- The traders' leaderboard of the API ranks 7 days, 30 days or all time, page by page, with PnL, win rate and account value.
- The traders export ranks 7 days, 30 days or all time, with PnL, win rate and account value.

### Fixed

- The exports of the traders, the top traders and the active users work again: they always failed.
- The exports of liquidations, vaults and builders no longer hold the same rows over and over.
- The dates picked for an export of HIP-3 fills, HIP-4 fills or funding are applied. They were ignored.
- The funding export holds up to 5,000 hours instead of 500.
- Filters that did nothing are no longer offered (the size of spot fills, the order of HyperEVM, HIP-3 and HIP-4 rows), and the order of completed trades is applied.

## 2026-11-25

### Added

- Preview deployments of the site can read the API and its live streams. They cannot change anything through it.

## 2026-11-12

### Changed

- Elysium analytics over long windows (7 days, 30 days) answer much faster.
- An Elysium contract profile is served from its last reading for up to 2 minutes, an address profile for up to 10 minutes.
- An Elysium launch lists its 20 largest holders.
- The public Elysium status says less about how the service is run, and still gives the time each stream's data goes up to.
- Routes that read the data indexer have a budget per client, so one heavy visitor cannot use up what everyone shares.

### Fixed

- When Redis is down, the request limits keep counting and recently fetched data is still served.

## 2026-11-11

### Added

- The Elysium status route says how each stream is really doing.
- Each closed day of Elysium data is compared with the provider and read again when it differs.

### Changed

- Elysium analytics are computed in the background on a schedule, so a visit never waits for a computation.
- The Elysium launchpad list is served 200 rows at a time.

### Fixed

- The Elysium fees total counts every fee, as the economics page does.
- Kiln graduations are stored, their history included.
- Launch prices and the names of new launches are right.
- The Elysium bridge data leaves no period unread and follows late status changes.
- One token that cannot be read no longer blocks the holder stats.
- A quiet bridge is no longer reported as late, and a stream reading its history for the first time is no longer reported as behind.

### Security

- Request bodies are counted per client before any route.
- WebSocket connection limits are applied at the handshake, and a flooding socket is closed.
- The Elysium RPC proxy weighs calls by the work they ask and keeps a share for each client.

## 2026-11-10

### Added

- Live Elysium mainnet blocks over the WebSocket.
- A read-only JSON-RPC proxy to the Elysium mainnet node.
- Each Elysium launch keeps its last price and what its curve sold.

### Changed

- Elysium analytics over wide windows are faster.
- The Elysium launchpad token list is served by pages instead of whole.

### Fixed

- An invalid frame on a refused WebSocket connection no longer stops the server.

### Security

- The Elysium RPC proxy counts every call and bounds what a call can ask.
- Elysium list routes count against each client's budget.

## 2026-11-05

### Fixed

- The leaderboard works again.

### Security

- Secrets stay hidden in the logs even when the log files cannot be created.

## 2026-11-04

### Fixed

- The TWAP list no longer empties when a live-data connection drops.
- Short stalls of the API caused by Redis writing to disk are gone.
