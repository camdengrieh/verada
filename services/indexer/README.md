# @varada/indexer

Ponder (^0.18) indexer for the Varada contracts on one production chain per process (Ethereum
mainnet, chain 1, with the Zama scheme; or Base, chain 8453, with the Noir scheme), plus a
read-only Hono API for the browser. Bigints are returned as decimal strings, lists are cursor-paginated and every
`/api/*` response carries `Cache-Control` and a weak `ETag`.

```sh
cp .env.example .env.local   # fill in RPC, addresses and START_BLOCK
pnpm --filter @varada/indexer dev
pnpm --filter @varada/indexer test
pnpm --filter @varada/indexer typecheck
```

Ponder needs Node >= 22.12 (`codegen`, `dev`, `start`); the tests and typecheck do not.

## Environment

| Variable | Meaning |
| --- | --- |
| `CHAIN_ID` | `1` (default, Ethereum) or `8453` (Base). Nothing else is accepted |
| `PONDER_RPC_URL_<id>` | RPC URL of that chain (`PONDER_RPC_URL_1`, `PONDER_RPC_URL_8453`), or a comma-separated list Ponder load-balances across. Fallbacks: `ETH_RPC_URL` on 1, `BASE_RPC_URL` on 8453 |
| `ETH_GET_LOGS_BLOCK_RANGE` | Optional. Fixed `eth_getLogs` block range; unset, Ponder finds the provider's limit from its error messages |
| `POLLING_INTERVAL_MS` | Optional. Realtime polling interval (Ponder default 1000) |
| `ENDAOMENT_ORG_DONATIONS` | Optional, default `on`. `off` leaves out the address-less `EntityDonationReceived` source (see [Base RPCs](#base-rpcs)) |
| `VOTING_SCHEME_KIND` | Optional, `zama` or `noir`. Default: the deployment record's kind for its scheme address, else Zama on 1 and Noir on 8453 |
| `FACTORY_ADDRESS` | `VaradaFactory` |
| `FEE_VAULT_ADDRESS` | `FeeVault` |
| `FEE_CONSOLIDATOR_ADDRESS` | `FeeConsolidator` |
| `QUOTE_REGISTRY_ADDRESS` | `QuoteRegistry` |
| `CAUSE_REGISTRY_ADDRESS` | `CauseRegistry` |
| `EPOCH_GOVERNOR_ADDRESS` | `EpochGovernor` |
| `DONATION_DISTRIBUTOR_ADDRESS` | `DonationDistributor` |
| `TOKEN_REGISTRY_ADDRESS` | `TokenProfileRegistry` (ENS labels, controller, editor, records, cause focus) |
| `CAUSE_CATALOG_ADDRESS` | `CauseCatalog` (published catalogue versions) |
| `CURATOR_REGISTRY_ADDRESS` | `CuratorRegistry` (curator agents, weekly curations; their `AgentVault`s are found through `AgentRegistered`) |
| `VOTING_SCHEME_ADDRESS` | The private-ballot scheme shared by both governors: `ZamaVotingScheme` on Ethereum, `NoirVotingScheme` on Base |
| `TAKEOVER_GOVERNOR_ADDRESS` | `TakeoverGovernor` |
| `ROTATION_GOVERNOR_ADDRESS` | `RotationGovernor` of live-donation tokens. Optional: unset indexes nothing for it. `VaradaLiveHook` and `LiveDonationVault` need no variable; they are found through the factory's `LiveModeConfigured` |
| `START_BLOCK` | Deployment block; every contract is indexed from it |
| `ENDAOMENT_START_BLOCK` | Optional. First block for direct Endaoment org donations (`EntityDonationReceived` from any address, for the donor leaderboards). Default `START_BLOCK`; set it earlier to rank donations made before launch |
| `DONOR_EXCLUDE` | Optional. Comma-separated addresses never ranked as wallet donors. Unset: Endaoment's own senders (`BaseTokenBucket` and `ndao.eth`, see `DEFAULT_DONOR_EXCLUDE` in `src/api/config.ts`). `none`: exclude nobody |
| `DATABASE_URL`, `DATABASE_SCHEMA` | Postgres (PGlite when unset) |
| `X402_ENABLED` | Optional. `true` mounts the paid data routes (`/x402/v1/*`, USDC, `exact` scheme). Needs at least one network below. Nothing settles on Ethereum mainnet; the facilitator of each network pays the gas |
| `X402_BASE_PAY_TO`, `X402_BASE_NETWORK`, `X402_BASE_FACILITATOR_URL`, `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | Base (default `eip155:8453`): platform treasury; Coinbase CDP settles unless another facilitator URL is set |
| `X402_ARC_PAY_TO`, `X402_ARC_NETWORK`, `X402_ARC_FACILITATOR_URL`, `CIRCLE_API_KEY` | Arc mainnet (default `eip155:5042`, USDC `0x3600…0000`): settled by Circle Facilitator Service (default `https://api.circle.com/v1/facilitator/x402`), with the Circle API key as bearer token. A settlement Circle reports as pending is never served |
| `X402_OPTIMISM_PAY_TO`, `X402_OPTIMISM_FACILITATOR_URL`, `X402_OPTIMISM_FACILITATOR_TOKEN`, `X402_OPTIMISM_NETWORK`, `X402_OPTIMISM_USDC` | OP Mainnet (default `eip155:10`): a third-party facilitator, default Dexter (`https://x402.dexter.cash`, keyless, gas-sponsored), optional bearer token. Quoted in native USDC `0x0b2C…Ff85` (EIP-712 `USD Coin` / `2`) as an explicit asset, since `@x402/evm` has no default for it; stock x402 clients must allow that asset (`spendControls.allowedAssets`) |
| `X402_PRICE_RANKINGS`, `X402_PRICE_HISTORY`, `X402_PRICE_CATALOG`, `X402_PRICE_NEWSLETTERS` | Route prices in USD (defaults 0.01, 0.10, 0.50, 0.02) |
| `X402_BASE_MIN_PRICE`, `X402_ARC_MIN_PRICE`, `X402_OPTIMISM_MIN_PRICE` | Optional per-network price floor in USD, e.g. a facilitator's per-settlement fee |
| `PRICE_FEED_DISABLED`, `ETH_PRICE_REFRESH_SECONDS` | ETH/USD for the API process (default on, refreshed every 90 s): CoinGecko `simple/price`, Coinbase spot as fallback, both free and keyless. Fetched in the background with a 5 s timeout, never by indexing handlers and never while a request waits; the last good value is served for up to 1 h, then `ethUsd` is null. It ranks mixed USDC/ETH amounts and is reported on `/api/stats`. `PRICE_FEED_DISABLED=true` makes no outbound calls (rankings then use the fixed $2,500 reference) |

The browser-facing options (`CORS_ALLOWED_ORIGINS`, rate limits, SSE limits, Endaoment proxy)
are documented in `.env.example`. The remaining optional variables (`SWARM_GATEWAY_URL` for agent
reports, `ENS_PARENT_NAME`, the `X402_*` paid routes) are listed with their defaults in
[`docs/ENV.md`](../../docs/ENV.md#indexer).

**Where the contracts come from.** With no `*_ADDRESS` variable set, the addresses, the rotation
governor and `START_BLOCK` (overridable) are the chain's deployment record bundled in `@varada/sdk`
(`contracts/deployments/<id>.json` + `<id>-live.json`), so `CHAIN_ID=8453` and an RPC are enough
for Base. Once any `*_ADDRESS` is set, all of them and `START_BLOCK` are required, as before; never a
mix. `pnpm --filter @varada/indexer deployment-env --chain 8453` prints the full set (including
`CHAIN_ID` and `VOTING_SCHEME_KIND`) from the records.

**ENS and prices on Base.** ENS lives on Ethereum: on Base, set `ENS_RPC_URL` to an Ethereum RPC
for donor names (unset, donors stay unnamed). ETH/USD on Base reads the 10-minute TWAP of the
WETH/USDC 0.05% v3 pool (`ETH_USD_POOL`, default `0xd0b5…F224`, `none` turns it off) before
CoinGecko and Coinbase; Ethereum keeps the public APIs only.

### Base RPCs

Probed 2026-11-23 from block 57,393,212: `mainnet.base.org` answers `eth_getLogs` with
`request limit reached` (unusable for backfill); `base-rpc.publicnode.com` serves up to 50,000
blocks per call but refuses calls without an `address` (so `ENDAOMENT_ORG_DONATIONS=off` there);
Tenderly's public gateway caps at 1,000 blocks, dRPC's free tier at 100, Blast and 1RPC at 10-50,
and Ankr and BlockPI need a key. Ponder reads these limits from the errors, so no setting is needed
beyond the switch.

The endpoint must also serve **archive blocks**: Base now makes a block about every 0.2 s, while
viem's Base chain says 2 s, so Ponder 0.18's startup search for a finalized block misses its first
guess and bisects from block 0 (its first probe is around block 30.5M). publicnode answers that
with `Archive requests require a personal token`, so publicnode alone never starts;
`mainnet.base.org` serves those blocks (but not `eth_getLogs`), and the pair
`https://base-rpc.publicnode.com,https://mainnet.base.org` backfills: Ponder retries each failed
request on the other endpoint. **Production** should use a paid Base endpoint that allows address-less
`eth_getLogs` (Alchemy, QuickNode, a dRPC or Ankr key) as the first `PONDER_RPC_URL_8453` entry,
with publicnode as a second entry for load-balancing, and keep `ENDAOMENT_ORG_DONATIONS` on. With
only free endpoints, run `ENDAOMENT_ORG_DONATIONS=off`.

Only the configured voting scheme is indexed. If a governor switches to a new scheme, add that
contract to `ponder.config.ts`; polls on an unindexed scheme show as `poll: null`.

## Tables

| Table | Key | Source |
| --- | --- | --- |
| `token` | `address` | `TokenCreated`; `name`/`symbol` read from the token at the launch block (empty strings if the read fails); profile columns (`label`, `labelhash`, `controller`, `editor`, `logoRef`, `suppressed`, `registeredAt`) mirrored from `token_profile`; `categoryMask`, `regionMask` mirrored from `token_focus` |
| `token_focus` | `token` | `FocusSet`: the cause focus fixed at launch (emitted before `TokenCreated`) |
| `catalog_version` | `version` | `CatalogVersionSet`: root, Swarm reference, entry count and `setAt` (a version applies to epochs starting after it) |
| `token_profile` | `token` | `TokenRegistered` and the registry's profile events. Kept separately because the registry emits before the factory in the launch transaction |
| `token_text_record` | `token, key` | `TextChanged` (latest value per key) |
| `profile_update` | event id | One row per controller, editor, text or logo change (the logo set during registration is not counted) |
| `fee_total`, `fee_collection`, `fee_consolidation`, `consolidation_failure`, `consolidation_total` | | Fee vault and consolidator. `FeesCollected` is one deposit with its totals: `fee_total.collections` counts deposits, and `fee_collection.depositSeq` is the token's 1-based deposit number |
| `fee_attribution` | event id | `FeesAttributed`: one non-zero part of a deposit, `causeAmount` earned in `accrualEpoch` credited to the pool of `epoch` (the accrual epoch, or the first unsettled one after it). Emitted just before the deposit's `FeesCollected`; the parts share its `depositSeq` and sum to its `causeAmount` |
| `cause_pool_attribution` | `token, epoch, accrualEpoch` | Running sum of `FeesAttributed` per pool epoch and accrual epoch (`causeAmount`, `parts`); the rows of an epoch sum to `epoch.causeAttributed` |
| `quote_asset`, `cause`, `org_deployment`, `donation` | | Registries and distributor |
| `epoch` | `token, epoch` | Votes, `EpochOpened` (`opened`, `openedAt`, `governor`, `scheme`), `EpochClosed` (`closed`, `closedAt`, clears `closeFailed`), `EpochCloseFailed` (`closed` and `closeFailed`, as on-chain; no `closedAt`), `NoVoteFallbackApplied` / `TallyTimeoutFallbackApplied` (`fallbackApplied`, `fallbackReason` = `no_votes` / `timeout`), `EpochFinalized`, donations, `BallotPrepared` (`prepared`, `preparedAt`, `catalogVersion`, `poolSize`, `pinnedCount`, `ballotSize`: the indexed choice bounded by the indexed cap, as the governor reads both in that transaction), `LaunchSnapshotSet` (`launchSnapshot`), `FeesAttributed` (`causeAttributed`), `Settled` (`settledAmount`, `settledAt`). `voterCount` equals `voteCount` |
| `epoch_option` | `token, epoch, index` | Options fixed by `BallotPrepared`: `orgId` from the event and `causeId = keccak256(orgId)` (also written by `EpochOpened`, cause ids only). The governor stores only a commitment, so this log is the source of the options |
| `epoch_schedule` | `startEpoch` | The governor's schedule segments (`EpochScheduleSet`): from epoch `startEpoch`, which starts at `startTime`, epochs last `length`, accept ballots in their last `votingWindow` and weigh over `holdWindow`; `setAt` is null for the constructor default (see below) |
| `timing_setting` | `id` | Last `TallyGraceSet`, `LaunchSnapshotDelaySet`, `CurationGraceSet` and `FeeVault.SettleGraceSet` value, by `id` (`tallyGrace`, `launchSnapshotDelay`, `curationGrace`, `settleGrace`) |
| `ballot_size_cap` | `id` | `BallotSizeCapSet`: the epoch governor's protocol ballot size cap (2..32; emitted at deployment). Absent: 32 |
| `token_ballot_size` | `token` | `BallotSizeSet`: the controller's own ballot size (`choice`, 0 follows the cap) from epoch `effectiveFrom` |
| `shortlist` | `token` | The controller's pinned causes. `ShortlistScheduled`: latest list `causeIds` from epoch `effectiveFrom`, and `previousCauseIds` before it. `ShortlistSet` is only used until the first scheduled event (`scheduled` false) |
| `poll` | `governor, token, scope` | Scheme `PollOpened`, `BallotCast` (`ballotCount`), `TallyRequested` (`closed`), `TallySubmitted` (`isFinal`, `counts`), `OutcomeRequested` (`closed`, `outcomeOnly`, `minWeight`), `OutcomeSubmitted` (`isFinal`, `winner`), Noir `TallyBatchSubmitted` (`processed`). `scope` is the epoch for the epoch governor and the proposal id for the takeover governor |
| `ballot` | `ballotRef` | `BallotCast`: voter and weight (public on-chain), never the choice. Noir: `ballotIndex`, `ex`, `ey`, `c` from the `BallotCiphertext` log right after it |
| `ballot_log` | `<txHash>:<logIndex>` | Noir `BallotCast` position, to join its `BallotCiphertext` |
| `takeover_proposal` | `proposalId` | `TakeoverProposed` and the lifecycle events; `lookbackSnapshot` and `circulatingWeight` from `getProposal`; `generation` = the token's executions when created |
| `takeover_token` | `token` | `TakeoverSuperseded` (emitted on every execution): `executions`, `lastExecutedProposalId` |
| `takeover_vote` | `voteRef` | `TakeoverVoteCast` |
| `vote` | event id | `VoteCast` |
| `live_mode` | `id` | Factory `LiveModeConfigured`: the live hook and vault |
| `live_token` | `token` | Live-donation token: hook `TokenConfigured` (fee config), vault `LiveTokenRegistered` (`threshold`, `initialCause`, `initialPeriod`), hook `PoolRegistered` (`quote`, `poolId`); all emitted before `TokenCreated` |
| `holder` | `token, account` | `VaradaToken` `Transfer`: running balance, `firstSeenAt`, `lastActiveAt`. Rows that reach zero are kept; mints and burns only move `holder_stat.supply` |
| `holder_stat`, `holder_day` | `token`; `token, day` | Nonzero holders, supply and transfer count; holder count at the end of each UTC day with a transfer |
| `token_market` | `token` | Quote asset (`quoteAssetOf`) and whether the token is currency0, read at launch (`TokenCreated`), or on the first trade if that read failed |
| `trade` | `<txHash>-<logIndex>` | PoolManager `Swap` on the token's pool, from the receipt of a transfer into or out of the PoolManager (see below) |
| `trade_hour`, `trade_stat` | `token, hour`; `token` | Per-hour buys, sells, volumes and tick range; lifetime totals and the latest price |
| `live_cause_total` | `token, causeId` | Vault `Credited` (`gross`, `platform`, `causeShare`), `Donated` (`donated`), `DonationDeferred` (`deferrals`, `lastDeferReason`); hook `FeeTaken` not converted adds to `heldQuote`, `HeldRetried` subtracts. Undonated credit is `causeShare - donated` |
| `live_fee`, `live_held_retry`, `live_donation` | event id | Hook `FeeTaken`, `HeldRetried`; vault `Donated` (`inSwap`, `orgDeployed`) |
| `live_vault_total` | `id` | Platform share accrued (`Credited`) and withdrawn (`PlatformWithdrawn`), skim count |
| `claims_conversion` | event id | Consolidator `ClaimsConverted` (`convertClaims`, used by the live hook) |
| `live_schedule` | `token` | Rotation schedule mirroring `RotationScheduleLib`: governor `TokenRegistered` (anchor, period), `PeriodChangeScheduled` (pending period from `pendingFrom`) |
| `live_cause_schedule` | `token, fromRotation` | Designated cause from a rotation on: the initial cause at rotation 0, then each `CauseScheduled` |
| `live_round` | `token, target` | `RoundFinalized`: `status` (`RoundStatus` name, including `NoBallot`), `winner`, `effectiveFrom` |
| `live_ballot` | `token, target` | Frozen ballot of a rotation poll (`BallotPrepared`): catalogue version, pool size, pin count, option cause ids; curated counts and epoch from `CuratedPicksUsed` |

**Epoch timing.** The epoch length, voting window and hold window are owner-set
(`setEpochSchedule`), so an epoch's boundaries are never `epochZeroStart + n * length`. The indexer
keeps the governor's schedule segments in `epoch_schedule`: segment 0 is the constructor default
(`epochZeroStart` read from the chain by the first handler that proves the governor live, 7 day
defaults), and every `EpochScheduleSet` adds a segment from its `startEpoch`, or replaces the stored
one with the same `startEpoch` (a pending change replaced, or epoch zero re-anchored before any token
registered). `start`, `end`, `votingOpensAt`, `length`, `votingWindow` and `holdWindow` of every epoch
come from `@varada/sdk`'s schedule math over these rows, the same as `EpochGovernor.epochStart` and
`votingOpensAt`. Until the governor was seen (or when the `epochZeroStart` read failed) they are null.
An epoch is TRADING until `votingOpensAt` (ballots revert `VotingNotOpen`), VOTING until `end`
(exclusive), then in its tally phase. The owner-set graces (`tallyGrace`, `launchSnapshotDelay`,
`curationGrace`, `settleGrace`) are served by `/api/epoch-schedule` as the last event value, or the
contract default (14 days, 1 day, 6 hours, 7 days) while no setter was called.

**Weight snapshots.** An epoch's weights are read at `snapshotFor(token, epoch)`: `start - 1`,
except in the launch epoch of a token registered without supply at that point, where the
governor sets a launch snapshot inside the epoch (`LaunchSnapshotSet`). The epoch detail's
`snapshot` follows the same rule, so it is known for the launch epoch even before the schedule is.

**Cause pools.** A deposit splits its fees by the epoch they were earned in. Each part goes to
the pool of that epoch, or of the first later epoch not yet settled, and the pool of an epoch is
paid out once (`Settled`). The epoch detail's `causePool` shows what was credited to the epoch
and from which accrual epochs, what is still held, and where fees earned in the epoch went when
its own pool had already settled (`carriedForward`).

**Pin schedules.** A change applies from the current epoch while its ballot is not prepared yet,
otherwise from the next one. The governor returns that epoch as `effectiveFrom`, so the current
epoch at the event is at least `effectiveFrom - 1`: a stored list scheduled from before that has
applied and becomes `previousCauseIds`; a list that has not applied yet is simply replaced. The API
resolves the list in effect from the epoch clock and the server time.

**Live rotations.** The RotationGovernor events that move the designated cause or the
rotation period are indexed (`TokenRegistered`, `CauseScheduled`, `RoundFinalized`,
`PeriodChangeScheduled`), plus each round's frozen ballot (`BallotPrepared`, `CuratedPicksUsed`);
votes, poll opening and closing, and period proposals are not. The API derives the current
rotation from `live_schedule` with the same arithmetic as `RotationScheduleLib`, and the
designated cause is the `live_cause_schedule` row with the highest `fromRotation` at or below it.

**Takeover reads.** `TakeoverProposed` does not carry the execution deadline, lookback snapshot
or circulating weight. The handler reads `getProposal(id)` at the proposal block (exact, since
parameters are captured per proposal), falling back to `end + params().executionWindow` for the
deadline; if both reads fail they stay null and the API never reports `Expired` for that
proposal. `snapshot` is `start - 1`.

**Superseded takeovers.** Several proposals of one token can be pending at once (the cooldown is
per proposer). Executing one makes every other pending proposal of the token created before it
`Superseded`. The contract tracks this with a per-token execution counter stamped on each
proposal; the indexer stores the same counter (`generation`, `takeover_token.executions`), which
also covers a proposal with a higher id that was created before the execution.

**Trades and holders.** Every Varada token is indexed as a child of `TokenCreated`: `VaradaToken`
takes every `Transfer` and keeps `holder` balances, `holder_stat` (nonzero holders, supply, transfer
count) and `holder_day`. A transfer into or out of the Uniswap v4 PoolManager also reads that
transaction's receipt and records each PoolManager `Swap` on the token's pool as a `trade` (keyed by
the Swap log, so the several transfers of one swap record it once), with `trade_hour` and
`trade_stat` totals. (An earlier separate source filtered `from: PoolManager` and `to: PoolManager`;
Ponder keeps one filter per event, so only sells were seen.) Swap amounts are the swapper's deltas
(positive is paid out to the swapper, checked against mainnet transfers), so a positive token delta
is a buy. The quote asset comes from `VaradaFactory.quoteAssetOf` at launch (`token_market`), with
the pool's starting price from the launch receipt's PoolManager `Initialize`
(`launch_sqrt_price_x96`), which prices a token nobody has traded yet; otherwise it is resolved on
the first trade. Limits:
amounts are before any hook fee taken as a delta; `trader` is the transaction sender, so a smart
account shows its bundler; a route that passes through the token inside one PoolManager unlock
without moving it in or out is not seen. Only Varada tokens are indexed, so the cost grows with
their activity, not with Uniswap's.

## HTTP API

All routes are `GET`, read-only, CORS-enabled and rate-limited per IP. Errors are
`{ "error": "invalid_request", "issues": [...] }` (400) or `{ "error": "not_found" }` (404).
No route accepts or filters by a wallet address of the viewer (see `docs/PRIVACY.md`).

| Route | Response |
| --- | --- |
| `/api/health` | `{ status: "ok" }` |
| `/api/tokens?cursor&limit` | `{ items: Token[], nextCursor }`; each item has every `token` column plus `feeTotals` |
| `/api/tokens/:address` | `Token & { feeTotals, profile, currentEpoch, shortlist, shortlistPending, ballotSize, focus }`; `currentEpoch` is `{ epoch, start, end, votingOpensAt, length, votingWindow, holdWindow } \| null` (null until the governor was seen) |
| `/api/tokens/by-label/:label` | Same as the detail; 400 unless the label passes `isValidLabel`, 404 if unregistered |
| `/api/activity?kind&token&cursor&limit` | `{ items: ActivityItem[], nextCursor }`; kind `live_donation` is a live-vault `Donated` (data: `causeId`, `org`, `amount`, `orgDeployed`, `inSwap`; no donor) |
| `/api/activity/stream?token` | Server-Sent Events, `Last-Event-ID` resume |
| `/api/causes`, `/api/causes/search?q` | Causes and the Endaoment search proxy |
| `/api/causes/leaderboard?cursor&limit` | Money given per cause, largest first: `totals` (`causes`, `donations`, `donated`), `items` (`rank`, `causeId`, `donated`, `donations`, `tokens`, and `org` with name, EIN, country, categories and regions once the catalogue is loaded; weekly `donation` and live `live_donation` gifts summed, USDC base units), `byCategory` (donated per category slug through the catalogue; an org in several categories counts in each; empty without the catalogue) and an offset `nextCursor`. ETH gifts are ranked at the live ETH price (else the fixed reference), reported as `ethUsdReference`. 503 `cause_totals_unavailable` without the repo |
| `/api/epochs/:token?cursor&limit` | `{ items: Epoch[], nextCursor }` |
| `/api/epoch-schedule` | `{ now, segments: [{ startEpoch, startTime, length, votingWindow, holdWindow }], currentEpoch, tallyGrace, launchSnapshotDelay, curationGrace, settleGrace, gracesSetAt }` (seconds; strings for big values) |
| `/api/epochs/:token/:epoch` | `Epoch & { start, end, votingOpensAt, length, votingWindow, holdWindow, snapshot, options, optionOrgIds, poll, donations, causePool }` |
| `/api/takeovers/:token` | `{ items: Proposal[] }`, newest first (at most 100) |
| `/api/takeovers/:token/:id` | `Proposal`; 404 if the id belongs to another token |
| `/api/polls/:governor/:token/:scope` | Raw `poll` row (`outcomeOnly`, `minWeight`, `winner` for outcome polls; Noir tally cursor `processed`) |
| `/api/polls/:governor/:token/:scope/ballots?offset=&limit=` | A poll's ballots in chain order (`limit` default 500, max 1000), `next` offset or null. On Noir each has its chain `index` and ciphertext `ex`, `ey`, `c`: what the keeper proves the tally over, without a log scan |
| `/api/chain` | The indexed chain: `chainId`, `name` (the `/status` key), `explorer`, `votingScheme`, `settlementAsset`, `startBlock`, `contracts` |
| `/api/live/:token` | Live-donation token: `rotation` (current index, period, `startedAt`, `nextRotationAt`, `pendingPeriodChange`), `designatedCause`, `nextCause`, `causes` (credited, donated, pending, held per cause), `totals`, `recentDonations`; computed at the server time. 404 for a token that is not live |
| `/api/tokens/:address/trades?side&cursor&limit` | `{ quote, quoteDecimals, items: Trade[], nextCursor }`, newest first. Each trade: `side` (`buy`/`sell`), `trader` (transaction sender), `sender` (contract that called `swap`), raw `tokenAmount`/`quoteAmount`, `price` (quote per whole token after the swap, float), `feePips`, `timestamp`, `txHash` |
| `/api/tokens/:address/holders?limit&exclude=contracts` | `{ holders, supply, items: [{ rank, account, balance, share, label, firstSeenAt }] }`, largest first; `share` is percent of supply; `label` is `pool`, `creator`, `burn` or `vault` for known accounts. `exclude=contracts` leaves out the pool, burn address and platform vaults |
| `/api/tokens/:address/holders/summary` | `holders`, `newHolders24h`, `supply`, `transfers`, `poolShare`, `creatorShare`, `contractShare`, `top10Share` (excluding contracts), `buckets` (holders and share per band: ≥1%, 0.1–1%, 0.01–0.1%, under 0.01%), `history` (holders per UTC day, last 30 days). 404 before the first transfer |
| `/api/tokens/:address/market?hours` | Last `hours` (1–168, default 24) of `hourly` rows (buys, sells, buy/sell volume in quote and token, open/high/low/close tick, `closePrice`), their `window` totals with `buyShare` (percent of trades that were buys), `lifetime` totals, latest `price` and `lastTradeAt` |
| `/api/discover?sort&mode&periods&quotes&categories&regions&q&tokens&cursor&limit` | `{ items: DiscoverItem[], nextCursor, total }`: every non-suppressed token with its market summary in one request (a few bulk table reads, memoised for 5 s, never one query per token). `sort`: `trending` (default; most trades in the last 24 h, then buys, then newest), `new`, `raised` (in USD: USDC tokens' 6-decimal `raised` against ETH tokens' wei at the live ETH price, or the fixed $2,500 reference while no price is known), `holders`, `change` (24 h price move). Filters: `mode` (`weekly` or `live`), `periods` (live rotation periods 0 to 4: 1h, 12h, 1d, 3d, 1w), `quotes` (pool quote asset addresses), `categories` / `regions` (a token matches when its cause focus overlaps; no focus indexed counts as any), `q` (name, symbol or label), `tokens` (up to 50 addresses, a bulk read). The cursor is an offset; the answer also carries `ethUsd` (the live price `raised` was ranked at, null when the fixed reference was used). Each item: token identity (`address`, `name`, `symbol`, `label`, `logoRef`, `creator`, `feeBps`, `createdAt`), `focus`, `donationAsset` (`usdc` or `eth`), `raised` and `platformFees` (in the donation asset: USDC 6 decimals or wei), `mode` (`{ kind: "weekly" }` or `{ kind: "live", period, periodSeconds }`) and `market`: `quote`, `quoteDecimals`, `price` (quote per whole token at the last trade), `change24h` (percent from the first trade price in the window), `volume24hQuote`, `trades24h`, `buys24h`, `sells24h`, `tradesTotal`, `lastTradeAt`, `quoteInPool` (quote buyers paid in minus sellers took out: launch liquidity is tokens only, so this is the pool's quote side before hook fees), `holders`, `supply`. The quote asset is recorded at launch (`token_market`), so pair filters work before a first trade |
| `/api/stats` | USDC totals (6 decimals): `platformFees`, `causeFees` (weekly pools), `donatedUsdc` and `donations` (weekly payouts), `liveCauseShare`, `liveDonatedUsdc` and `liveDonations` (live-donation tokens), plus counts of `tokens`, `votes`, `epochsFinalized`, `causes`. The top-level sums cover USDC-donation tokens only; `eth` holds the same sums for ETH-donation tokens in wei. `ethUsd` is USD per ETH from the server's price feed (null when the feed is off or no source answered within the last hour) and `ethUsdAt` when it was fetched (Unix seconds, null with it). Raised for causes is `causeFees + liveCauseShare` in USDC plus `eth.causeFees + eth.liveCauseShare` at the ETH price (the web uses its own pool price first, `ethUsd` as the fallback) |
| `/api/active-tokens?sinceEpoch=&sinceTime=` | Tokens with fees credited to a pool of epoch `sinceEpoch` or later, ballots or a curation-skip request in one of those epochs, a pin change or a launch at or after `sinceTime` (seconds), with the reasons as booleans (`fees`, `voters`, `curation`, `pins`, `launched`). Fees count once collected (`FeesAttributed`); the keeper checks uncollected LP fees on chain and reads `/status` to tell whether this listing is caught up. The keeper opens current epochs only for these. |
| `/api/catalog` | Loaded catalogue: `root`, taxonomy version, org and entry counts, per-category and per-region org counts, `bucketSizes`, and `names`: `{ count, root, shardBits }` for the `<label>.org.<parent>` names the build registers (the names tree's size and `VaradaOrgResolver.root()`), null on a build without names |
| `/api/catalog/search?q&categories&regions&offset&limit` | `{ items: CatalogOrg[], total }` (comma-separated slugs; none means any). `q` matches the name, the ENS label (a full `<label>.org.…` name too) and the EIN (hyphen optional). Orgs that match the whole query exactly (name, label or EIN) come first, then the rest by catalogue rank, highest first. About 50 ms per query over 240k orgs |
| `/api/catalog/pool?categories&regions` | `{ poolSize, buckets: [{ bucket, category, region, size }] }` |
| `/api/catalog/entries?at=bucket:index,...&root=` | `{ root, items: [{ bucket, index, orgId, proof }] }`, at most 100 entries (what the keeper's `prepareBallot` and round preparation need). With `root` (optional), from the loaded snapshot with that root, or 404 `catalog_root_unavailable` when none has it |
| `/api/catalog/causes?ids=0x..,...` | `{ items: CatalogOrg[] }` by cause id, at most 50 (names for ballot options) |
| `/api/agents` | `{ items }`: the curator agents (label, ENS name, category, signer, vault, active flag, description) with `totals` and the `latest` report (`epoch`, `reportRef`, `catalogVersion`). 503 until the agents repository is wired |
| `/api/agents/:label` | One agent with `totals`, up to 52 `reports`, `latestCurations` (region, count, weight, picks root), credited `donors` and `gifts`; 400 for an unknown label |
| `/api/agents/:label/reports/:epoch` | The agent's signed weekly report fetched from Swarm (`SWARM_GATEWAY_URL`) and checked against the on-chain curations, per region; 404 `report_unavailable` when the report cannot be fetched |
| `/api/agents/:label/picks/:epoch/:region` | Merkle proofs of the picks for one region; 404 `report_mismatch` when the report's picks root differs from the one on chain |
| `/api/catalog/orgs/:id` | `{ root, org, entries }` by org id, cause id, EIN or Endaoment id, entries with proofs |

The `/api/catalog/*` routes answer 503 `catalog_unavailable` until the snapshot at
`CATALOG_SOURCE` (a directory, or a Swarm gateway URL such as `https://<gateway>/bzz/<swarmRef>`)
has loaded. The catalogue is held in memory (the full ~240k-org catalogue settles at about 1.2 GB
RSS and peaks at about 2.1 GB while it loads); clients
should compare `root` with `CauseCatalog.rootOf` for the version they use.

A failed load is retried on its own, so the routes recover without a restart once the source is
reachable (for example a Swarm upload that is still syncing and answers 500 for some chunks).
Each snapshot in `CATALOG_SOURCE` retries independently, indefinitely, 15 s after the first
failure and then doubling to a 10 minute cap (15 s, 30 s, 1 min, 2 min, 4 min, 8 min, 10 min, ...).
A load that returns a catalogue whose `root` is not a 32-byte hex counts as failed, and so does one
still running after 15 minutes (its requests are aborted, so a gateway that stalls on an unsynced
chunk cannot leave the routes at 503 with no retry pending). A snapshot that
loaded is never fetched again; to serve a new one, change `CATALOG_SOURCE` and restart. The log
line names only the error class and the retry, never the URL or a response body
(`catalogue load failed: TypeError; retry 3 in 60s`). Each attempt of a full catalogue needs the
peak above on top of the rest of the process, so size the task for that.

`CATALOG_SOURCE` may be a comma-separated list. The first snapshot is the one every route serves;
the others are served only by `/api/catalog/entries?root=`. Ballots use the version in effect at
their epoch's start, and live-mode rotation rounds keep that version until the next weekly epoch
starts, so after `CauseCatalog.setVersion` mid-week, list the new snapshot first and the previous
one second until the next epoch starts. Without it, the keeper cannot prepare that week's
remaining rotation rounds: the indexer answers 404 `catalog_root_unavailable` for their version.
Each extra snapshot adds its own memory.

```ts
type Token = {
  address, creator, pool, hook, lpTokenId, feeBps, metadataUri, createdAt, createdBlock, txHash,
  name: string, symbol: string,
  label: string | null, labelhash: Hex | null, controller: Hex | null, editor: Hex | null,
  logoRef: Hex | null, suppressed: boolean, registeredAt: string | null,
};
// Detail only. `profile` is null until the token is registered.
// `shortlist` is the pinned causes in effect for the current epoch
// (null when none); `shortlistPending` is a list scheduled from a later epoch (`causeIds` may be
// empty: all pins removed), or null. `focus` is null until `FocusSet` is indexed.
profile: { label, labelhash, controller, editor, logoRef, suppressed, registeredAt,
           textRecords: Record<string, string> } | null;
shortlist: Hex[] | null; shortlistPending: { causeIds: Hex[], effectiveFrom: string } | null;
// `ballotSize`: the protocol `cap` (32 until one is indexed), the token's own `choice` (0 follows
// the cap) and the epoch it applies from, and `size`, what its next unprepared ballot gets
// (`ballotSizeFor`, assuming a 32-option scheme). A prepared epoch keeps its own `ballotSize`.
ballotSize: { cap: number, choice: number, size: number, choiceEffectiveFrom: string | null };
focus: { categoryMask: string, regionMask: number, categories: string[], regions: string[] } | null;

type Epoch = {
  token, epoch, winningCauseId, finalizedAt, voteCount, donatedAmount, donatedPayout, donatedAt,
  opened: boolean, openedAt, closed: boolean, closedAt, closeFailed: boolean, voterCount: number,
  fallbackApplied: boolean, fallbackReason: "no_votes" | "timeout" | null,
  governor: Hex | null, scheme: Hex | null,
  prepared: boolean, preparedAt, catalogVersion: number | null, poolSize: string | null,
  pinnedCount: number | null, ballotSize: number | null,
  launchSnapshot: string | null, causeAttributed: string,
  settledAmount: string | null, settledAt: string | null,
};
// Detail only. `end` is exclusive; `snapshot` = `snapshotFor(token, epoch)` (weights are read
// there): `launchSnapshot` when set, else start - 1.
start: string | null; end: string | null; snapshot: string | null; options: Hex[];
poll: { opened, closed, isFinal, optionCount, counts: string[] | null, ballotCount, scheme } | null;
// USDC base units. `accruals`: credited to this pool, by accrual epoch (ascending);
// `carriedForward`: earned in this epoch but credited to a later pool. `pending` is 0 once settled.
causePool: {
  attributed: string, pending: string, settledAmount: string | null, settledAt: string | null,
  accruals: { accrualEpoch: string, causeAmount: string, parts: number }[],
  carriedForward: { epoch: string, causeAmount: string, parts: number }[],
};

type Proposal = {
  proposalId, token, proposer, newController, start, end, executionDeadline: string | null,
  snapshot, lookbackSnapshot: string | null, circulatingWeight: string | null,
  quorumWeight, forWeight, againstWeight, closed, tallied, executed, canceled,
  ballotCount: number, createdAt, txHash,
  state: "Active" | "Closing" | "Defeated" | "Succeeded" | "Executed" | "Canceled" | "Expired"
       | "Superseded",
};
```

`state` follows `TakeoverGovernor.state` using the indexed fields and the server clock: canceled,
then executed; once tallied, defeated unless FOR reaches the quorum and beats AGAINST, expired after
the execution deadline, else succeeded; before the tally, active until `end` unless closed early,
expired after the deadline, else closing. An active, closing or succeeded proposal is
`Superseded` when another proposal of the token executed after it was created.

### Activity kinds

`launch`, `fees`, `consolidated`, `donation`, `vote`, `epoch` (finalized), and:

| Kind | Timestamp | `data` |
| --- | --- | --- |
| `token_registered` | registration | `label`, `labelhash` |
| `profile_updated` | change | `field` (`controller`, `editor`, `text`, `logo`), `key` (text only), `value` |
| `epoch_opened` | `openedAt` | `epoch`, `governor`, `scheme` |
| `epoch_closed` | `closedAt` | `epoch`, `voterCount` |
| `takeover_proposed` | creation | `proposalId`, `proposer`, `newController`, `start`, `end`, `quorumWeight` |
| `takeover_executed` | execution | `proposalId`, `newController`, `forWeight`, `againstWeight` |
| `tally_submitted` | `finalAt` | `governor`, `scope`, `optionCount`, `ballotCount`, `counts` |
| `trade` | block | `side`, `trader`, `tokenAmount`, `quote`, `quoteAmount`, `tick` |

Item ids are `<kind>:<key>`; `kind` accepts a comma-separated list. `txHash` is null for the
epoch, takeover-executed and tally kinds.

The legacy unversioned routes (`/tokens`, `/epochs`, `/winners`, ...) and `/graphql` are served
from the same app and include the new columns and tables.
