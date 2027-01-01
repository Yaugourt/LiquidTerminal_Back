# Changelog

What changed for the people who use Liquid Terminal or its API, in plain words, newest first.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). There are no version numbers: `main` is deployed to production, so a section is the date a change reached `main`.

How to use it: every pull request whose change is visible to a user adds one line under `[Unreleased]`, in the right group (Added, Changed, Fixed, Removed, Security). While there, it moves the lines of pull requests already merged under the date of their merge.

## [Unreleased]

### Fixed

- `GET /portfolio-margin/overview` and `/accounts`: when the scan of the accounts is switched off, the blocks that need it say so (`PM_ACCOUNTS_OFF`), instead of `PM_ACCOUNTS_NO_COPY`, which means that a first reading is on its way.
- HYPE Buybacks: when the income of no day is whole, the comparison of the purchases with the income says so, and no longer that the days of the fund were not read. The days left out for want of an origin of the income are no longer put down to the fund either.
- `GET /priority-fees/overview`: the gossip burn (in all, by day, by slot and by winner) adds the prices read from the next auction as well as the stored ones, as `gossipCycles.costs` already gives them. The two disagreed.
- Spot token and HIP-4 market pages: when the data provider is down and our own limit holds back a first reading of the candles, it is made as soon as there is room, no longer 2 minutes later (10 for the daily candles). On a busy server the price, the hours and the order size could stay without a figure for 8 minutes.
- HYPE Supply: what the launch wallets still hold is checked every day on a busy server too. The check could wait for hours for a free moment to ask Hyperliquid, and the panel then had nothing to show or an old reading; it now takes the first one, and the log says when it waits.
- HYPE Supply and Stablecoins: the supply of the day and the USDC that moves between HyperEVM and HyperCore are recorded on a busy server too. Both could go a whole day without a row, for want of a free moment to ask Hyperliquid. So are the gossip auctions of Priority fees: the Spot order books now leave them that moment. On a very busy server a Spot order book can then come up to about 2 minutes later than before.
- After a restart, live figures (global stats, HLP, HIP-4 markets, Spot order books) are no longer slowed down by the history the server reads again: that history now waits for the moments the live reads leave, and takes a little longer to come back. It keeps coming back on a busy server and while the data provider is down, so the vault and validator readings and the daily buybacks of the Assistance Fund no longer stay empty for as long as that lasts.
- Priority fees: the total burned has its value in dollars again. Since 30 December the price of HYPE on the first day of the series, 13 April 2026, was no longer read, and the total with it.
- `GET /traders/days`: when the daily figures cannot be read, the answer says so (`TRADERS_SAMPLES_NOT_READ`) instead of saying that no day is stored, and the read is tried again after a minute rather than at every request.
- `GET /dat/overview`: the daily closes of HYPE no longer wait for somebody to open a HYPE page. The page asks the HYPE section for them, which reads them once for both; a first answer waits 3 seconds at most, and the statements never depend on them.
- HYPE, Priority fees and Projects: the price of HYPE read during a day is no longer given as the close of that day once midnight has passed, and a day of priority fees read before it ended stays marked partial. The close is empty until it is read again.
- Builder codes: the history of one builder leaves out a day that was not read whole, instead of counting it as a day of low fees. The Trends page already did.
- Vaults: the follower counts of HLP are marked old when the latest one is over two days old, even when the read that gave it is recent.
- API: `GET /market/portfolio-margin/history` says when its samples were read (`readAt`).
- Telegram bot: after linking a site account to another Telegram, the new chat can see and pause the alerts it receives from the site.
- Positioning no longer gives an account value for a wallet (it was the main perps account alone, wrong for unified, portfolio margin and HIP-3 wallets), and the ranking gives no open result, rather than 0, where the provider only knows an empty main account.
- The HIP-4 answers date their blocks by the list of markets: the template registry, read once an hour, no longer makes a list read a minute ago look up to an hour old. The time of the registry comes with the rules of a market (`rules.data.templatesReadAt`).
- The live order book (`/ws`, `l4book`) says `unreachable` instead of `no_book` when our own stream to the data provider is down, so a pair with a book is no longer described as having none. A viewer who asks again for a coin with no book is now answered too.
- The Spot Tokens and Overview answers say whether the bridged figures can be shown (`bridged.data.figuresReady`): after a cold start they are not until the 20 most traded base tokens have been tried, instead of reading as no bridged asset and 0 %.
- The liquidation figures (stats, charts, top lists) no longer lose about a third of the liquidations that are filled in from the data provider's history: an empty liquidator-only row sat in their place. The priced row is now the one kept.
- Telegram: after an account is deleted, its owner can link Telegram to a new account. The old link stayed and refused it for good.
- A liquidation recording that stopped is no longer served as a calm market: when the latest liquidation recorded on any market is over 15 minutes old, the Overview, the Liquidations tab and the page of one market are marked late (`LIQUIDATIONS_FEED_LATE`, with `lastEventAt`), and with an empty table they give no figure at all (`LIQUIDATIONS_NO_EVENTS`) instead of zeros.
- Telegram market alerts: a restart of the server no longer sends again an alert already received (funding above a rate, a 24 h move). They also follow their owner to a newly linked Telegram, instead of stopping while the site showed them active; and a liquidation cascade names and links the market as Hyperliquid spells it (kPEPE).
- Telegram: deleting an account also removes the alerts that follow its wallet lists. They went on, for the account and for the people following its public lists.
- Elysium directory: the links of Chainzy and ELYSA.FUN no longer carry the referral code of someone else.

### Added

- `GET /traders/days`: one row per closed UTC day for the Traders section, with the addresses that traded, the fees paid, the wallets liquidated and the close of BTC. A day that is not whole is left out, and nothing new is asked of any data provider.
- Priority fees: `GET /priority-fees/gossip/daily` gives, for each day over, the HYPE burned by the gossip auctions of each slot, with how many of its auctions were recorded and how many were bought. It adds the auctions we record, so it is a floor, and a day with under 90% of them is marked. No parameter, nothing read upstream.
- HYPE: `GET /hype/supply` gives how much the largest addresses hold together (`concentration`), the fund's buys beside an estimate of one day of staking rewards (`buysVsRewards`) and what the wallets of the launch hold now (`launch`, checked once a day). `GET /hype/buybacks` gives what the fund paid beside the highest and lowest price of each day (`prices`). `GET /hype/overview` and `GET /hype/revenue` give the daily range of HYPE and of BTC.
- API: `GET /stablecoins/flows/history` gives the USDC that moved between HyperEVM and HyperCore day by day (90 days at most) and hour by hour over the last week, and `GET /validators/queue/history` the unstaking queue day by day (a year at most). Both start where our own record started.
- API, fields for new charts: `GET /hip3/dexs` gives the volume, open interest and oracle gap of every live market and the registrations by month (also in `GET /hip3/auctions`), `GET /hip3/share` the open interest by category, `GET /hip4/markets` the USDC locked in the markets that close each day.
- Priority fees: `GET /priority-fees/payers/daily` gives, for each day kept, the share of the HYPE paid by the largest payer and by the ten largest, and how many of the 100 largest are new against the 30 days before. The daily ranking is a paid read, off by default (`PRIORITY_FEES_PAYERS_DAILY_ENABLED`): until it is on, only the days read just after midnight for the page are kept, and the answer says the data is not collected.
- Traders: `GET /traders/win-rate` sets the share of trades won against the net result over 24 hours, for the 50 addresses with most volume and the 50 with most trades. It reads nothing more than the lists already kept, and costs no credit.
- Validators: `GET /validators/overview` gains `concentrationByDay`, for each day kept the share of the stake held by the Hyper Foundation validators and how few validators hold more than a third. A script run by hand (`npm run validators:backfill`, a dry run unless told otherwise) can add the days of the past year from the data provider; it has not been run.
- Vaults: `GET /vaults/hlp` gives the gain of HLP's own account over 30 days (`composition.rows[].gain30dUsd` of the `own` row; since creation it stays null, the parts do not add up over that time), and `GET /vaults/user-vaults` gives `glance.concentration`, the share of the value held by the n largest open vaults. Both come from answers already read: no new call.
- Builder codes: `GET /builder-codes/overview` gives the running share of the 100 largest builders rank by rank, `GET /builder-codes/builders/:address` the new users, the volume and the fees by month of a builder followed, and `GET /builder-codes/trends` the new users among the builder-user pairs of each day. All from what was already read or stored.
- Projects: `GET /projects/overview` has a new block, `history` (how far each linked project is from its best stored day, and its change week by week counted in HYPE), and gives every linked project with a TVL instead of ten. `GET /projects/:slug` gives the stored days of a project in dollars and in HYPE, its peers with a TVL, and what it has lent out. `GET /projects/directory` gives every filtered row with a TVL and the links listed by category. No new upstream call: the days are those of `project_tvl_day`.
- Vaults: `GET /vaults/hlp/daily` gives HLP's result of each day against the value liquidated that day, with how far back the stored liquidations go, and its follower count against its value. The daily results cost no credit and are always kept. The follower counts are a paid read, off by default (`VAULTS_HLP_DAILY_ENABLED`): until it is on, the answer says they are not collected.
- Portfolio margin: `GET /portfolio-margin/funding-vs-loan` sets the daily funding of a HYPE short against the USDC borrow rate, per year, closed days only, fees left out. The funding is a paid read, one a day, off by default (`PM_FUNDING_VS_LOAN_ENABLED`): until it is on, nothing is read and the answer says the data is not collected.
- API: `GET /spot/markets` answers one more block, `breadth`: for each complete UTC day held, the pairs with $10,000 or more of volume and the share of the five largest.
- API: `GET /hip3/share`, the volume and open interest of HIP-3 against all perp markets for up to 90 days, and perp volume by category over the last 35. A day with markets missing from the record is left out, with the reason.
- `GET /priority-fees/overview`: `gossipCycles.costs` gives the price of each gossip auction of the last 24 hours by slot, also for those the data provider kept no price for: the next auction starts at 10 times it. An unsold auction, the newest one and one before a missing reading have no price and say why.
- `GET /priority-fees/overview`: each day of `daily` also says how many fills paid priority, how many fills there were in all and how many addresses paid (`fills`, `allFills`, `payers`), null when they were not read.
- `GET /priority-fees/overview`: the figures of the rebuilt Priority fees page in blocks (order priority burned and its payers over 24 h or 7 d, the daily burn, the last fills that paid priority, the gossip priority auctions and their winners), each with its status, read time and sources, an ETag, and a switch (`PRIORITY_FEES_ENABLED`).
- Portfolio margin has its own routes for the rebuilt page: `GET /portfolio-margin/overview` (borrowed, lent and collateral, every reserve with the caps of Hyperliquid's documentation and the part in use, the accounts found by the scan with their debt, collateral and hedges), `GET /portfolio-margin/accounts` (20 accounts a page) and `GET /portfolio-margin/history` (the 4 hour samples of a reserve). Hyperliquid's portfolio margin ratio of the 100 largest borrowers can be read every 15 minutes behind `PM_RATIO_ENABLED` (off).
- `GET /portfolio-margin/overview` has a new block, `stress`: how far the price of HYPE must fall before each borrower found passes its liquidation line. An estimate from the formula of Hyperliquid's documentation, with the debt it covers and its share of all that is borrowed.
- Traders, liquidated wallets: a window our table holds no liquidation for is `unavailable` instead of a zero, and the block is `stale` when the last stored liquidation is more than 2 hours old.
- `GET /traders/exposure`: the open positions of the wallets of the positioning cohort (native markets, top traders and not the market) by leverage, margin type and distance to liquidation, the whole list and the exposure by market, with the liquidated wallets of the last 24 h. Hyperliquid's own liquidation price, never filled in when absent; distances above 100 % are counted apart as indicative. The positioning loop now also keeps each member's open positions (`positioning:positions:v1`), from the states it already reads: no new upstream call.
- `GET /traders/overview`: the figures of the Traders Overview in blocks (addresses that traded in 24 h, 7 d, 30 d and all time; the results, sizes and concentration of the accounts Hyperliquid lists; liquidated wallets in 24 h; the Top 5 of the 7 day ranking; the largest open positions of the positioning cohort), each with its status, read time and sources, an ETag, and a switch (`TRADERS_ENABLED`).
- `GET /traders/leaderboard`, `GET /traders/activity` and `GET /traders/distribution`: the Leaderboard (listed accounts from Hyperliquid's ranking file, or the data indexer's ranking of every address, never mixed; ROI from $10,000 of value and $100,000 of volume, win rate from 10 round trips), the Activity (counts of addresses that traded, our hourly samples of the 24 hour count with gaps and weekday means, the most active addresses) and the Distribution (size classes, concentration, results by size and their spread, the four windows in one answer, no address). Same blocks, ETag and switch as the Overview; the Distribution adds no upstream call.
- `GET /builder-codes/overview`, `GET /builder-codes/builders` and `GET /builder-codes/builders/:address`: the figures of the rebuilt Builder codes pages in blocks, each with its status, read time and sources, an ETag, and a switch. Shares are only given when the total and the ranking are read in the same minute; user counts are never added across builders; codes withheld by default are answered without their name.
- `GET /builder-codes/trends?range=`: the daily history of builder fees behind the Builder codes Trends page, in blocks (coverage of the days read, fees by builder, builder-user pairs, active builders, concentration, weeks) from the stored daily files of Hyperliquid, plus the recent 24 hour, 7 day and 30 day figures of the data indexer. A day with no reading is null, never 0.
- `GET /builder-codes/trends` says what each app charges: `rates`, the builder fees of a day over the volume of the same day in basis points, for the 12 largest builders of the last 30 days, with each median. A day not read, or without volume, is null.
- `GET /builder-codes/builders/:address` gives `history`: the fees and users of the builder day by day over five weeks, from the stored daily files, the median day of the last week against the four before (for the builder and for all those followed), and its best seven days in a row. A day whose file is still to come is null; an address whose files are not read has the reason `BUILDER_CODES_NOT_TRACKED`.
- Projects routes: `GET /projects/overview` (counts of the directory and the third-party index figures), `GET /projects/directory` (one page of the directory, filters and counts), `GET /projects/:slug` (one project, its index figures on Hyperliquid, the newest rows of its category) and `GET /publicgoods/summary` (counts of the approved public goods).
- `GET /projects/overview` tells deposits from HYPE's price: `moves`, the change over 30 days of each linked project's value on Hyperliquid (a third-party index, read once a day) beside the change of HYPE over the same 30 days.

### Security

- API: the IP address of the node that won a gossip auction is no longer given whole. `GET /priority-fees/overview`, `GET /indexer/hip3/priority-fees/gossip/history` and `GET /indexer/hip3/priority-fees/gossip/status` give it with its last number hidden (its last half for IPv6), and beside it a key (`key`, `previousWinnerKey`, `winnerKey`) that tells two winners apart.
- The candles of a HIP-4 market and of a spot token page have a daily ceiling of data provider credits each (`HIP4_CANDLES_RELAY_CREDITS_PER_DAY`, `SPOT_CANDLES_RELAY_CREDITS_PER_DAY`, 100,000 by default): past it they are read from Hyperliquid.
- A submitter's own public goods no longer carry the moderator's internal notes; a rejected entry carries a separate reason written for the submitter (`rejectionReason`, new column: apply the content migration).

### Fixed

- The Positioning cohort no longer holds wallets that trade HIP-3 alone: once an hour the native volume of each candidate is read, and a wallet with none is left out, so the cohort's figures speak of wallets the page can see (the positions read are native only).
- Link previews: reading a page takes a bounded time whatever the page holds, and its title is no longer glued to those of its icons.
- The TWAP figures of the Perpetuals pages count apart the orders refused at their start (an error with nothing executed, often for missing margin): `byStatus.refused` and a `refused` count sit beside `started`, which no longer includes them, and the error share is of the orders that traded.
- The liquidations the provider dated years in the future are now repaired by the server itself at start (their time and mark price divided by the multiple the provider applied), instead of by a script someone had to run. A repaired row comes back into its real day in every figure. The rows no rule explains stay out of every window and stay counted in `quality.futureRows` of `GET /perps/liquidations`, which is one figure for every period and scope. `LIQUIDATIONS_FUTURE_REPAIR_ENABLED=false` switches the repair off.
- The holders of a spot token asked by its name are its own: `PUMP` opens the list of PUMP, not the one of UPUMP which the site also shows as PUMP. Before, the answer depended on which of the two had traded more.
- The title of a HIP-4 price market writes its strike in full ("ETH above 1,484.8"): from 1,000 up it was rounded to the unit, which misstated the condition of the market. This holds for the new `/hip4/*` answers and for the `/indexer/hip4/*` ones.
- Traders Activity: the average of a weekday counts each day once. It mixed every day with the day before, so a Monday carried half of its Sunday.
- The liquidation figures (stats, top, per coin, charts) no longer count about 13 rows dated years in the future: they sat in every window, even the last hour, and the routes disagreed with one another. The totals change accordingly. The mark price of such rows is repaired too.

### Changed

- `GET /priority-fees/overview`: the rankings of the addresses that paid most (`payers24h`, `payers7d`), a paid read, are off by default. They then answer `unavailable` with the reason `PF_PAYERS_OFF`; `PRIORITY_FEES_LEADERBOARD_ENABLED=true` turns them on.
- `GET /market/spot` no longer lists the stablecoin that is no longer issued, nor counts its volume in the total: its market against USDC is left out, so the spot volume, the total market cap and the number of pairs go down a little. A token quoted in it keeps its row, and a TWAP order in that market reads "retired token".
- HIP-4 Settled: when many markets close at once, their results can take a few hours to appear instead of about one, the most traded first. They now share a fixed part of the Hyperliquid budget with the Spot order books.
- The HIP-3 registry and auction and the Perpetuals Liquidity books are now read through the data provider first, and from Hyperliquid only when the provider fails, which keeps their load off Hyperliquid's 1,200 request weight a minute (the answers' `source` says which one gave a figure; `HIP3_REGISTRY_SOURCE`, `HIP3_AUCTION_SOURCE` and `PERPS_LIQUIDITY_SOURCE=hyperliquid` restore the former behaviour). With the provider down, the Liquidity books of the 48 largest markets keep coming from Hyperliquid at a bounded pace and the others go stale.

### Added

- The hourly history of the Perpetuals tables is no longer empty at the start: once, when the server starts, a background job fills the paid funding rate of the last 14 days of every market (the data provider first for native markets, Hyperliquid for HIP-3 markets, one Hyperliquid call a minute) and another the hourly open interest of the last 8 days (the data provider, 3 credits a call), each only where the table has no figure, so a restart continues and the live figures are never overwritten. `GET /perps/funding`, `/perps/funding/heat`, `/perps/funding/history`, `/perps/oi` and `/perps/oi/history` carry a new field `historyFill` (`state`, `marketsDone`, `marketsTotal`, `marketsFailed`, `depthDays`) that says how far the fill is. On by default; `PERPS_FUNDING_FILL_ENABLED=false` and `PERPS_OI_FILL_ENABLED=false` switch them off.
- `/hype/buybacks` gives the part of the HYPE/USDC spot volume the Assistance Fund bought, by full UTC day over 90 days at most (`shareOfVolume`); a day whose purchases or volume are not known is named and left out.
- The API gives the figures of the HYPE section in four answers (`/hype/overview`, `/hype/supply`, `/hype/buybacks`, `/hype/revenue`), one block per panel, each with its own read time: price, supply from the maximum to the circulating figure, what the Assistance Fund holds and buys per UTC day (a day that was not read is named, never zero), the protocol's income by origin with measured and estimated apart and with or without the reserve payment, staking and holders. When a source is down the last reading is served with its date.
- The API gives the figures of the Vaults section in four answers (`/vaults/overview`, `/vaults/hlp`, `/vaults/user-vaults`, `/vaults/vault?address=`), one block per panel, each with its own read time: value, net flow, gain and return kept apart, each with its window and no annual return; HLP counted once with its inner vaults, with one net flow taken from its own ledger; the largest user vaults read one by one, and how many are; a searchable table of all vaults, closed ones on request; and the page of any vault with its falls, terms, depositors, positions and movements. When a source is down the last reading is served with its date.
- `GET /vaults/overview` has a new block, `results`: for each vault read one by one, its return, deepest fall, gain and net flow over 30 days, and the hours between two points of the series.
- `GET /traders/exposure` has a new block, `funding`: what the open positions read would pay or receive in one hour at the current funding rate, by market. Native markets only; not the funding paid.
- `GET /vaults/user-vaults` has a new block, `cohorts`: the user vaults opened each quarter, how many are closed today, open with less than $1K and open with $1K or more.
- The API gives the figures of the Stablecoins section in six answers (`/stablecoins/overview`, `/supply`, `/peg`, `/flows`, `/reserve-yield` and `/stablecoin?symbol=`), one block per panel, each with its own read time: the dollars counted (the USDC reserve and the real supply of USDT0 and USDE, with its proof), spot balances and holders by day, order books and how far the closes sit from $1, the USDC credited to HyperCore over the last 24 full hours, and the reserve yield payments with the next one expected (or late). A figure no source gives is null with its reason, and the USDC reserve is recorded once a day from now on.
- `GET /stablecoins/flows` counts both ways of the HyperEVM route: the USDC sent from HyperCore to the USDC system address and the net, over the 24 hours and hour by hour, beside the USDC credited and the part of it that went to the linked contract.
- The API gives the Validators section, one answer per page: `/validators/overview`, `/validators/set` (every registered validator with its stake, commission, reward rates and uptime), `/validators/stakers` (the 100 largest stakers, the staking tiers and the count over every staker), `/validators/flows` (what was delegated, undelegated and moved from one validator to another, and the 7 day queue) and `/validators/validator?address=` (one validator, found by its address or its signer's). Rates are Hyperliquid's reward rates, net of commission, always with their window; a jailed or inactive validator has none, with the reason. Validators' descriptions come without web addresses.
- `/dat/overview` gives the daily closes of HYPE since the first statement (`closes`), with their read time, to set against the costs the companies publish.
- The API gives the DAT page in one answer (`/dat/overview`): what three public companies state, in dated documents, that they hold in HYPE, each statement with its document, its place, the sentence that carries the figure and its age, the change since the statement before, and the latest statements added up with what that sum mixes. A rounded or approximate figure says how finely it is known, and so does a change computed from it. The shares of the supply and the dollar values use the price and supply the API already reads, or are null with a reason.
- The API gives the Spot Order flow tab (`/spot/order-flow`): the running spot TWAP orders with what is left to execute (an estimate), to buy and to sell, pair by pair and against each pair's 24 hour volume, what became of the orders of the last 24 hours with why some ended in error, the trades of $10,000, $50,000 and $100,000 and more of 24 hours, and the latest trades of the 8 busiest pairs.
- The API gives the Spot Launches tab (`/spot/launches`): the deploy auction and its next slot, the past slots, what deploys paid, month by month and by price band, what became of the tokens sold, those with no pair yet, every past sale with its token and, when the deploy actions are held, how many purchases were refused and why.
- The API gives the page of one spot token (`/spot/token/:index` and its `/candles`): price, pairs with their spread, depth and cost, the pairs it is the quote of, the latest trades of each pair, supply, deployer and deploy cost, and its perpetual with the gap to it when the two prices are within 5 %.
- The API gives the Spot Tokens tab (`/spot/tokens`): every spot token with its 24 hour volume, price, circulating supply, market cap only when the supply can be checked (else the reason), deployer and deploy date, the largest holder of those whose list is read, the bridged assets, the ten busiest deployers and what the market caps stand on. Holder lists are now read for every token from $10,000 of volume that needs one, 40 at most.
- The API gives the Spot Markets tab (`/spot/markets`): every spot pair with its price, 24 hour change, volume and share (or why one is missing), the volume by day of the whole market with the largest pairs apart, the pairs by size of volume, and for the 30 most traded pairs the spread, the depth within 10 basis points of the mid and the cost of a $10,000 order, from order books read every 5 minutes (`SPOT_BOOKS_ENABLED`).
- The Spot Overview and Tokens tabs now name the deployer, the deploy date and the gas of the tokens Hyperliquid gives no details for, read from the past sale of their deploy slot (28 bridged tokens on 26 December, not 25; 523 tokens with a deployer, not 366).
- The API gives the figures of the Spot Overview in one answer (`/spot/overview`), one block per panel: the volume of 24 hours and where it sits, the spot fees, the volume by day over 60 days, the movers above a minimum volume, the ten most traded tokens with a market cap only when the supply can be checked (else the reason), the quote tokens, the bridged tokens, the latest deploys and the slot of the deploy auction.
- The API gives the page of one HIP-4 market (`/hip4/market/:kind/:id`): its deployer, closing time, contracts and collateral with their rank, its outcomes with the last price of each side, the rules written out, and for a settled market its result and what is no longer available. A named outcome answers with its question. Its hourly price candles over 14 days (`/hip4/market/:kind/:id/candles?outcome=`) are read only while someone looks at them.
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
- The Perpetuals Open interest tab can show how full each HIP-3 DEX is: `/perps/oi` fills its `limits` block (the DEX's total open interest cap, how much is used and what is left, the market caps added up, the transfer cap) from a read that starts with the server, once an hour (3 credits a call, 648 a day for the 9 DEXes). It is on by default since 2026-12-14 (`PERPS_OI_LIMITS_ENABLED=false` switches it off); before its first copy, and switched off, `limits` says it is not read.
- The API gives the figures of the Perpetuals market page: `/perps/market/:id` (one market's row and rank, its large trades of the last hour or day, its TWAP orders, the journal of its changes: listings, delistings, leverage, isolated-only, reaching or leaving the open interest cap, and its closed trades summary, which is off until `PERPS_MARKET_CLOSED_ENABLED=true`) and `/perps/price/history` (its hourly mark price over 24 hours, 7 days or 30 days, with its gaps). The journal starts the day the change is deployed: a market with no event has had no change since then, and the answer says when the journal began.
- The API gives the figures of the Perpetuals Liquidity tab: `/perps/liquidity` (for each market the spread and the dollars resting within 0.1 %, 0.5 % and 1 % of the price on each side, ranked by depth, spread or the cost of a $100 K order, with the totals by DEX) and `/perps/liquidity/history` (one market's hourly depth, spread and order cost over 24 hours, 7 days or 30 days, with its gaps). Hyperliquid shows only 20 price levels a side, so on the busiest markets a depth beyond a few basis points is read from coarser books and is a lower bound, said so with its upper bound next to it; a side no book reaches is empty, never 0. The 48 largest markets are read every 5 minutes and the others every hour. The cost of an order for the 40 markets beyond the Overview's eight uses a paid source and is off until `PERPS_LIQUIDITY_COST_EXTENDED_ENABLED=true`: those rows say so.
- The API gives the figures of the Perpetuals Order flow tab (`/perps/order-flow`, for the last hour or day): the TWAP orders by status and the flow of the finished ones, the TWAP orders running now valued at the market price (exact when the live feed followed them, estimated and said so otherwise), the large trades ($100,000, $500,000 and $1,000,000 and up, by who took the liquidity and by liquidation where we know it, with the biggest and the newest), the closed trades summary and the daily result of the last 10 days (that one is off until its cost is measured). The large trades are kept in memory from the live feed, so right after a restart the window starts from when the feed came back, and the answer says so (`coverage`) instead of showing less as if it were all.
- The API gives the Perpetuals Positioning tab: `/perps/positioning` (what the 80 best traders hold, by coin and in total, with their share of each market's open interest, who they are, how the group changed, and its history over 24 h, 7 d or 30 d), `/perps/positioning/coin` (one coin by the hour), `/perps/positioning/leaderboard` (the provider's ranking of traders over 7 d, 30 d or all time, by result or by volume, with who is in the group) and `/perps/positioning/hip3-leaderboard`. The two rankings are computed only while someone looks at them. When the source is down the last copy is served as `stale`, not an error. The old `/top-traders/positioning` route no longer starts an 80-call refresh from a request: it serves the last copy of the loop, and answers 503 before the first one.
- The API gives the Perpetuals Funding tab's history: `/perps/funding/heat` (the hourly funding of the 60 markets with the most open interest on one shared time axis, over 7 or 14 days) and `/perps/funding/history` (one market's hourly funding over 7, 14, 30 or 90 days, with its gaps). Each hour is the paid rate when we hold it and the sampled rate otherwise, said per market (`paid`, `mixed`, `sampled`); an hour with neither is empty, never 0. Reading the paid rates from the data providers is off until `PERPS_FUNDING_PAID_ENABLED=true`, so for now the figures are the sampled rates.
- The API gives the figures of the Perpetuals Open interest tab: `/perps/oi` (the totals and shares, volume over open interest, the 1 h, 24 h and 7 d changes, the split by DEX and by category, how concentrated the open interest is, the biggest movers, the markets at their cap, every market) and `/perps/oi/history` (the hourly open interest of all, native or HIP-3 markets, or of one market, over 24 hours up to a year, with its gaps). A change we cannot compute yet is empty, never 0, and a young history says where it starts; the DEX limits are not read yet.
- The API gives the figures of the Perpetuals Funding tab (`/perps/funding`): the headline (who pays, the weighted average or median, the effect of the market that moves it), the highest and lowest rates, the dollars paid a day by longs and by shorts (an approximation, said as such), the same asset on several venues, the cuts by DEX and category, the markets that changed side, and each market's average rate over 24 hours, 7 days and 30 days. The averages and the changes of side come from our own hourly table and say what they are made of (`paid`, `sampled` or `mixed` rates) and how much of the window they cover; a figure with under 80 % of the window is empty, and a table that is still filling says so instead of showing zeros.
- The API gives the figures of the Perpetuals Liquidations tab (`/perps/liquidations`): totals, long and short, the market table, size classes, the largest events, the busiest minutes, a timeline and the state of the table, for the last hour, day, week or month, for all markets, the native ones or HIP-3. `/perps/liquidations/market` gives the same for one market. The `coin` filter of the historical liquidation routes now refuses a market that does not exist.
- Operators can read the data provider's liquidation history again for a chosen window of up to 7 days (`npm run liquidations:reread`, a dry run unless `--apply`), to repair a gap left by an outage of the live feed or days damaged by the old twin bug. Nothing runs it by itself.
- The API lists every HIP-3 market in one answer: the data provider's figures (fees, trades, totals, halted or not) read every minute, with Hyperliquid's live price, funding, open interest and 24 h change in between.
- Each live HIP-3 market of that answer also carries its premium, its impact prices and its 24 h volume in the market's own unit.
- The API lists every tradable perpetual market, native and HIP-3, in one answer (`/perps/markets`): open interest in dollars, 24 h change, annual funding, premium, volume, with the time its figures were read and a status that says when a source is missing or old. It can be narrowed to some DEX or to a category.
- The API gives the figures of the Perpetuals Overview in one answer (`/perps/overview`), one block per panel: volume, open interest and market counts split between native and HIP-3, price moves, funding, the largest markets, the DEX and the last 24 hours of liquidations (long and short, with the events that have no side counted apart). Each block says when its data was read and whether it is whole, old or missing.
- The Overview compares its volume and its open interest with their own value 24 hours earlier, and gives the protocol's fees: the figure of the last 24 hours with its spot, perpetual and HIP-3 parts, and 30 daily points built from our own hourly readings (a day we have no reading for is named as missing, never counted as zero).
- The API gives the hourly price line of the markets the Overview lists, and the hourly funding of its funding lists, over the last 7 days (`/perps/series`): an hour with no figure is empty, a market with fewer than 24 figures is left out, and the answer may be kept for 5 minutes. The 7-day change of a market (`chg7d`) is now filled where its line exists, and empty for a market with less than 6 days of history.
- The Overview shows, for each HIP-3 market, how much of its open interest cap is used, and which markets are at their cap (`capUsd`, `capUsedPct`, `atCap`), the full name of each DEX, and a new block with the volume, open interest and weighted move of each category (stocks, indices, commodities and the rest). A market Hyperliquid lists in no category is counted as `other`, a category a DEX wrote in the singular (`Stock`) is counted with its plural, also in a copy kept before that rule, and the markets list can be narrowed with `?category=` (`?category=stock` finds the `stocks` markets).
- The Overview gives the cost of a market order of $10 K, $100 K and $1 M on the eight largest markets (spread, cost in basis points, how many minutes of the hour the order book was recorded), and the TWAPs of the last 24 hours: how many started, how many are running, the part that ended in error, and the order flow (bought, sold and net by market, from the TWAPs that finished or were stopped). TWAP figures count perpetual markets only. When the day holds more TWAPs than the source reads (6,000), the block says it covers only the newest hours and how many.

### Removed

- `GET /market/stablecoins` no longer counts the retired stablecoin: it is out of `totalStablecoins` and of its 24 h change, and the answer drops its amount, holders, HIP-2 and change fields. The front stops reading them first, so ship the front's removal before this.

### Fixed

- The history of builder codes no longer misses days: a day whose files Hyperliquid publishes late is waited for instead of being counted as empty, and the days missed since 3 November are read again.

### Fixed

- Spot tokens whose supply is only a "no limit" placeholder no longer show a market cap of thousands of billions of dollars.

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
