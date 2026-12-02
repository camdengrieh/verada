---
title: Deploying to Ethereum mainnet
description: The exact command sequence, checklist, pause and rollback procedures for deploying the Varada contracts to Ethereum mainnet, rehearsed on a mainnet fork.
---

# Deploying to Ethereum mainnet

Varada runs on two production chains: **Ethereum mainnet (1)**, the original deployment with Zama
voting, and **Base (8453)** with Noir voting. Both have their own deployment record, services and
keeper; [Ethereum and Base](BASE.md) explains what differs. This page is the Ethereum deployment; the
Base go-live is [Base production](#base-production-8453). Every deployment is rehearsed first on a
fork of its chain, with the same scripts.

> **This deployment has no third-party audit.** It ships on the team's own AI-assisted reviews only
> ([Security and audit coverage](SECURITY.md)), the mainnet-fork test suites, and the rehearsal
> recorded below. What that does and does not cover is in
> [Launching without an independent audit](#launching-without-an-independent-audit). Read it before
> you broadcast.

The deployment is two owner-run scripts and a handful of manual owner transactions:

| Step | Script | Sender | What it does |
| --- | --- | --- | --- |
| Deploy | `contracts/script/DeployV3Routes.s.sol` (`runV3()`) | deployer | deploys and wires all 18 contracts (weekly and live mode), starts the ownership transfers, writes the manifest |
| Configure | `contracts/script/ConfigureRoutes.s.sol` (`run()`) | `OWNER` | accepts ownership, registers the quote assets with their routes, seeds the price references, sets the fallback cause |
| ENS | `contracts/script/SetParentResolver.s.sol` | owner of `varada.eth` | points `varada.eth` at the new resolver (last step) |

`DeployV3Routes` is `DeployLive` (which is `Deploy` plus live mode) with the safeguards a mainnet run
needs. `Deploy.s.sol` and `DeployLive.s.sol` are unchanged and remain the source of the constructor
wiring.

## What must be redeployed, and why

The route format of `QuoteRegistry` and the hops of `FeeConsolidator` change (Uniswap v3 and v2 hops
next to v4 hops). Almost every contract holds one of the two as an immutable, so nothing can be
repointed in place: **the whole system is deployed fresh from one deployer nonce sequence.**

| Contract | Changed by the route change | Reason it is redeployed |
| --- | --- | --- |
| `QuoteRegistry` | yes | new route format |
| `FeeConsolidator` | yes | executes the new hops; holds the registry, vault and governor as immutables |
| `VaradaHook` | no | `feeConsolidator` is immutable, and the hook address is re-mined (flags `BEFORE_INITIALIZE`, `BEFORE_SWAP`, `AFTER_SWAP`, `AFTER_SWAP_RETURNS_DELTA`) because its init code hash changes |
| `VaradaLiveHook` | no | `consolidator` and `quoteRegistry` are immutable; re-mined (adds `BEFORE_SWAP_RETURNS_DELTA`, `BEFORE_DONATE`) |
| `VaradaLpLocker` | no | `feeConsolidator` is immutable |
| `VaradaFactory` | no | `quoteRegistry`, `hook`, `locker` are immutable |
| `FeeVault` | no | `factory` is immutable (and the factory address changes) |
| `TokenProfileRegistry` | no | `factory` is immutable; so labels start empty |
| `EpochGovernor`, `RotationGovernor`, `TakeoverGovernor`, `CuratorRegistry` | no | hold the profile registry as an immutable |
| `VaradaResolver` | no | holds the profile registry and curator registry; `varada.eth` must be pointed at it |
| `LiveDonationVault`, `DonationDistributor` | no | tied to the governors, the factory and the consolidator |
| `CauseRegistry`, `CauseCatalog`, `ZamaVotingScheme` | no | no dependency on the changed contracts, but they are wired to the new governors and owned by the same owner, so they are deployed with the rest. The catalogue is republished and the causes re-added. |

Two consequences:

- **Hook salts are mined inside the script** (`_mineHook`, `_mineLiveHook`, CREATE2 through the
  deterministic deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C`), against the init code that
  includes the final constructor arguments. Nothing is mined by hand and no salt is passed in. If a
  contract's constructor changes, the next dry run mines the new salt.
- **There is no migration.** If an earlier deployment ever carried live tokens, they stay on the old
  contracts and are not moved. (No mainnet record exists in this repository yet; the only prior runs
  are fork rehearsals.)

When the v3 route format lands on `main`, run a fresh dry run first. If a constructor or the
`QuoteRegistry` route struct changed, `Deploy.deploy` and `ConfigureRoutes._hop` are the only places
to adapt; the safeguards, manifest and sequence below do not change.

## What you provide at the one-command step

| Needed | Detail |
| --- | --- |
| deployer key | a **fresh** key used only for this deployment, in a Foundry keystore (`cast wallet import varada-deployer --interactive`) or a Ledger. Never a file in the repository, never `--private-key`. |
| deployer funds | **0.15 ETH** on the deployer. The rehearsal used 49.6M gas for the deploy plus 1.5M for configuration, which is 0.1 ETH at 2 gwei. The script refuses to run below `MIN_DEPLOYER_BALANCE_WEI` (default 0.1 ETH). |
| `OWNER` | the address that will own every admin contract (EOA now, multisig later). If it is not the deployer, it needs ETH for about 24 configuration transactions (0.02 ETH is plenty) and must accept ownership. |
| `PLATFORM_TREASURY` | the address that receives the platform's 10% share; also the `addr` of `varada.eth` |
| `ETH_RPC_URL` | a mainnet RPC (a paid or private one; the public nodes drop old state, which breaks fork rehearsals after a few minutes). Not stored anywhere by the scripts. |
| `ETHERSCAN_API_KEY` | optional, for `--verify` |
| `SITE_SWARM_REF` | optional: the Swarm reference of the site feed manifest (the default contenthash). It can be set later. |
| fallback cause | the cause that wins an epoch with no votes: `FALLBACK_CAUSE_ID`, `FALLBACK_ORG_ID`, `FALLBACK_ORG_ADDRESS` (Endaoment org). **Required before the first payout.** |
| the `varada.eth` owner | whoever owns `varada.eth` on ENS must run the last step, with their own key or Ledger |
| the cause catalogue | calldata from `varada-catalog calldata` (the owner publishes it) |

Keep keys out of the repository and out of shell history. The scripts never read a key from the
environment or from a file; the sender is whatever account forge is given.

## 0. Prepare

From `contracts/`, at the exact commit you will deploy:

```sh
forge clean && forge build
export ETH_RPC_URL=<mainnet RPC>
export OWNER=<owner> PLATFORM_TREASURY=<treasury>
export DEPLOYER=$(cast wallet address --account varada-deployer)
```

The addresses depend on the deployer's nonce, so nothing else may send from the deployer between the
dry run and the broadcast.

## 1. Dry run on a fork (nothing is sent)

```sh
forge script script/DeployV3Routes.s.sol --sig "runV3()" \
  --rpc-url $ETH_RPC_URL --sender $DEPLOYER
```

Without `--broadcast` forge only simulates. A dry run does not touch `deployments/1.json` or
`1-live.json`; it writes `deployments/1-manifest-dryrun.json`. Check that:

- the script ends with `Script ran successfully`;
- all 18 addresses are logged and the manifest is printed;
- the estimated gas fits the deployer's balance.

## 2. Rehearse on an anvil fork (recommended, no funds at risk)

```sh
anvil --fork-url $ETH_RPC_URL --chain-id 1 --port 28545
# in another shell, with fresh test keys (cast wallet new) for deployer, owner and trader
forge script script/DeployV3Routes.s.sol --sig "runV3()" --rpc-url http://127.0.0.1:28545 \
  --private-key <TEST KEY> --broadcast --slow          # reverts: ConfirmationMissing (expected)
CONFIRM_MAINNET_DEPLOY=I-HAVE-RUN-THE-FORK-REHEARSAL \
forge script script/DeployV3Routes.s.sol --sig "runV3()" --rpc-url http://127.0.0.1:28545 \
  --private-key <TEST KEY> --broadcast --slow
```

then configure (step 4) and, to exercise the lifecycle, the rehearsal script
`script/RehearseFork.s.sol` (`REHEARSAL_FORK=yes`; test keys only; phases `catalog()`, `trade()`,
`collect()`, `settle()`). See [Rehearsal results](#rehearsal-results).

## 3. Broadcast the deployment

```sh
CONFIRM_MAINNET_DEPLOY=I-HAVE-RUN-THE-FORK-REHEARSAL GIT_COMMIT=$(git rev-parse --short HEAD) \
forge script script/DeployV3Routes.s.sol --sig "runV3()" \
  --rpc-url $ETH_RPC_URL --account varada-deployer --broadcast --slow \
  --verify --etherscan-api-key $ETHERSCAN_API_KEY
```

- `--broadcast` without `CONFIRM_MAINNET_DEPLOY` reverts with `ConfirmationMissing`. The phrase is a
  deliberate speed bump, not a secret.
- `--slow` sends each transaction only after the previous one is mined, so a failure stops the run at
  a known point. If the run stops part-way, rerun with `--resume` instead of starting again.
- Output: `deployments/1.json`, `deployments/1-live.json` and `deployments/1-manifest.json` (all
  git-ignored). The manifest holds every address, the deploy block, the deployer, owner and treasury,
  the commit, and ready-made `indexerEnv` and `webConfig` objects. Review it, then force-add the
  mainnet record deliberately.

## 4. Configure (as `OWNER`)

```sh
FALLBACK_CAUSE_ID=<keccak256(abi.encode(orgId))> FALLBACK_ORG_ID=<bytes32 EIN> \
FALLBACK_ORG_ADDRESS=<Endaoment org address> \
forge script script/ConfigureRoutes.s.sol --sig "run()" \
  --rpc-url $ETH_RPC_URL --account varada-owner            # dry run first
# then the same command with --broadcast --slow
```

It reads `deployments/1.json`, `1-live.json` and `script/config/mainnet-routes.json`, and:

1. accepts ownership of the 13 owned contracts where `OWNER` is the pending owner (skips the rest);
2. registers each quote asset with its route (`QuoteRegistry.addQuoteAssetWithRoute`), skipping any
   already registered;
3. seeds the price reference of every route pool (`FeeConsolidator.seedReferences`). **Required:**
   until then every hop reverts and fees stay held;
4. adds the fallback cause and makes it the default (`CauseRegistry.addCause`,
   `EpochGovernor.setDefaultCause`) when the `FALLBACK_*` variables are set.

It is safe to rerun. `mainnet-routes.json` currently lists WETH, WBTC, AMZNon and SLVon, each with a
single v4 hop to USDC. Every pool in it was checked to be initialised on mainnet. To add a quote asset
(the other Ondo stocks, more crypto assets), append an entry. **Seed references only when the pool
trades at a fair price**, and never add a quote asset whose balances can shrink (rebasing tokens).
Confirm every pool id and its liquidity before adding it; the file's `_comment` lists the Ondo
stocks that are still to be added.

Ondo stocks pause and trade only in market hours; a re-anchor of the reference
(`FeeConsolidator.setReference`) is the owner's tool after a legitimate large gap (for example the
market reopening).

## 5. Remaining owner steps

In this order, after step 4:

1. **Publish the cause catalogue:** `CauseCatalog.setVersion`, calldata from `varada-catalog calldata`.
   Launches revert until a version exists with at least two entries for the launch focus.
2. **Register the curator agents** in `CuratorRegistry` and link each agent wallet (`linkAgentWallet`).
3. **Fund the Zama fee account** used by the tally keeper (see `services/publisher`).
4. **Set the site contenthash** with `TokenProfileRegistry.setDefaultContenthash`, if `SITE_SWARM_REF`
   was not known at deploy time.
5. **Point `varada.eth` at the new resolver** (last, because it is the step users can see):
   `forge script script/SetParentResolver.s.sol --rpc-url $ETH_RPC_URL --broadcast --account <ens-owner>`.
   The script reads the resolver from `deployments/1.json` and checks everything first.
3. **Publish the cause catalogue:** `CauseCatalog.setVersion`, with calldata from
   `varada-catalog calldata`.
4. **Add a fallback cause and set it as the default:** `CauseRegistry.addCause`, then
   `EpochGovernor.setDefaultCause`. **Required:** without it, an epoch with no ballots cannot pay out.
5. **Add the quote assets and their routes:** `QuoteRegistry.addQuoteAssetWithRoute`. Do not add a
   quote asset whose balances can shrink. Any ERC-20 qualifies: the registry needs only the asset,
   a label (`Kind`, which nothing reads but the UI) and a hookless v4 route of at most three hops
   that ends in USDC. Adding a new asset is configuration, never a contract change; the factory
   only reads `isAllowed` and `decimals`, and the consolidator only follows the route.
   `script/AddQuoteAssets.s.sol` does this for the curated set (see "Quote assets" below).
6. **Seed the route price references:** `FeeConsolidator.seedReferences` (or `setReference`) for every
   route pool. **Required:** until then, every route hop reverts and fees stay held.
   `AddQuoteAssets` seeds the pools it uses that have no reference yet.
7. **Register the curator agents** in `CuratorRegistry`, and link each agent wallet
   (`linkAgentWallet`).
8. **Fund the Zama fee account** used by the tally keeper (see `services/publisher`).
9. **Set the site contenthash** with `TokenProfileRegistry.setDefaultContenthash`, after the first site
   publish, if `SITE_SWARM_REF` was not known at deploy time.

### Quote assets

Tokens accrue fees in their quote asset and consolidate to USDC; the quote asset can be WETH, any
other liquid crypto asset, or an Ondo token. USD pricing for the UI comes from the same on-chain
pools (no oracle), and the pickers order assets by route depth.

```bash
# Dry run (default; reads the live registry and pools, broadcasts nothing even with --broadcast):
QUOTE_REGISTRY=0x.. FEE_CONSOLIDATOR=0x.. forge script script/AddQuoteAssets.s.sol --rpc-url $ETH_RPC_URL
# Apply (the signer must own both contracts; use a keystore or hardware wallet):
APPLY=1 QUOTE_REGISTRY=0x.. FEE_CONSOLIDATOR=0x.. forge script script/AddQuoteAssets.s.sol \
  --rpc-url $ETH_RPC_URL --broadcast --account <owner keystore>
# ASSETS=WBTC,cbBTC limits the run to those symbols.
```

Survey (Ethereum mainnet, hookless v4 pools, price impact of a swap to USDC along the best route,
from `V4Quoter`, 7 Nov 2026):

| Asset | Route | $10k | $100k | Verdict |
| --- | --- | --- | --- | --- |
| WBTC | WBTC/USDC 0.3% | about 0% | 0.2% | included |
| cbBTC | cbBTC/USDC 0.3% | about 0% | 0.1% | included |
| wstETH | wstETH/ETH 0.01%, ETH/USDC 0.05% | 0.1% | 2.2% | included |
| UNI | UNI/USDC 0.3% | 0.2% | 2.3% | included |
| AAVE | AAVE/USDC 0.3% | 0.3% | 2.7% | included |
| LINK | LINK/ETH 0.3%, ETH/USDC 0.05% | 0.6% | 2.7% | included (the direct USDC pool is 12% at $100k) |
| USDT | USDT/USDC 0.01% | 0.01% | 9% | left out: fine for small trades, thin beyond $50k |
| DAI | via ETH (the USDC pools are out of range) | 4.5% | 18% | left out |

The bar is 3% at $100k. Ondo tokens: of the 451 in the SDK list, only AMZNon, TSLAon, GOOGLon, USOon,
USDon (USDC pools) and SPYon (through ETH) have a hookless pool; all are thin (a $1k swap moves the
price 2% to 9%), so they are registered for completeness and the web app gates their launches on depth.
CRCLon and SLVon have a pool but no quotable depth and are skipped. Re-run the dry run before
applying: it re-checks every hop and skips (and logs) what has gone.

## 4. After launch
   It reads the resolver from `deployments/1.json` and checks everything first.

## 6. Point the services at the new deployment

`node contracts/script/manifest-to-config.mjs contracts/deployments/1-manifest.json indexer` prints the
indexer environment; `... web` prints the web configuration. Both come from the manifest, so they match
the deployment exactly.

## 5. Deploy the indexer

The indexer (`services/indexer`) is the only always-on read path. Its AWS stacks are in `infra/`; the
full parameter list and secrets are in [`infra/README.md`](../infra/README.md). Nothing below runs
until you hold an AWS session for the target account; the offline checks need none.

**Start block and addresses.** Generate them from the deployment records instead of copying them:

```sh
pnpm --filter @varada/indexer deployment-env --dir ../../contracts/deployments --format cdk   # -c flags for infra
pnpm --filter @varada/indexer deployment-env --dir ../../contracts/deployments --format env   # services/indexer/.env.local
```

`START_BLOCK` is `deployBlock` from `1.json`, the block of the first deployment transaction, so the
backfill covers the whole system and nothing earlier. `ROTATION_GOVERNOR_ADDRESS` comes from
`1-live.json`; the live hook and vault are found through the factory.

**Offline checks** (no credentials):

```sh
cd infra && pnpm test && pnpm typecheck
npx cdk synth -c account=111111111111 -c region=us-east-1 -c availabilityZones=us-east-1a,us-east-1b \
  -c envName=prod -c indexerDomainName=<host> -c indexerCertificateArn=<arn> \
  -c indexerCorsOrigins=<origins> $(pnpm --silent --filter @varada/indexer deployment-env --dir ../../contracts/deployments --format cdk)
```

**Deploy order** (prerequisites and commands in `infra/README.md`, "Deploy"): bootstrap, RPC secret,
`Network`, `Data` and `Indexer` with `indexerDesiredCount=0`, push the image, redeploy with
`indexerImageTag` and the chain values from above, then point DNS at `LoadBalancerDnsName`.

**Behaviour to rely on:**

- *One writer.* `ponder start` locks its database schema, so `indexerDesiredCount` and
  `indexerMaxCount` are capped at 1. For availability run a second, independent environment (a
  mirror) and list both URLs in the web app's `indexerUrls` (`NEXT_PUBLIC_INDEXER_URLS`, or
  `config.json`). The client tries them in order and fails over on network errors and 5xx.
- *Schema per build.* `DATABASE_SCHEMA` is `varada_<hash of image tag and chain values>`. A new image
  backfills into a new schema while the old task serves, and the load balancer sends it traffic only
  once `/ready` answers 200 (up to one hour of grace). The container health check is `/health`
  (liveness only), so a backfilling task is not restarted. After a rollout, drop the previous
  schema: `DROP SCHEMA varada_<old> CASCADE`.
- *Reorgs.* Ponder reverts unfinalized blocks itself; the indexer needs no extra handling. Use an RPC
  provider with `eth_getLogs` over wide block ranges; several URLs (comma-separated in the RPC
  secret) are load-balanced.
- *CORS.* `indexerCorsOrigins` lists the origins that may read the API: the exact site origins
  (`https://varada.eth.limo`) and suffix patterns for gateways (`*.eth.limo`, `https://*.bzz.link`).
  `*` is refused in prod. Other origins receive no CORS headers.
- *Rate limits and caching.* Per-IP token bucket (`RATE_LIMIT_RPS`, `RATE_LIMIT_BURST`, with
  `TRUST_PROXY_HOPS=1` behind the ALB); `/api/*` answers carry `Cache-Control` and a weak `ETag`.
  No access logs are kept (docs/PRIVACY.md).

**Verify after deploy:**

```sh
curl -fsS https://<indexer>/health                       # 200 as soon as the process is up
curl -fsS -o /dev/null -w '%{http_code}\n' https://<indexer>/ready   # 200 once the backfill is done
curl -fsS -H 'Origin: https://varada.eth.limo' -D- https://<indexer>/api/stats | grep -i 'access-control\|cache-control\|etag'
```

Compare `/status` with the chain head to see how far behind the indexer is.

See [Security and audit coverage](SECURITY.md) for what has been reviewed and the operational
requirements the contracts rely on.
| Where | Setting | Value |
| --- | --- | --- |
| `services/indexer` | `START_BLOCK` | the manifest's `deployBlock` (the chain head when the script simulated, so at or before the first deployment transaction; indexing from it is safe, and a little early). Must be greater than 0. |
| `services/indexer` | `FACTORY_ADDRESS`, `FEE_VAULT_ADDRESS`, `FEE_CONSOLIDATOR_ADDRESS`, `QUOTE_REGISTRY_ADDRESS`, `CAUSE_REGISTRY_ADDRESS`, `EPOCH_GOVERNOR_ADDRESS`, `DONATION_DISTRIBUTOR_ADDRESS`, `TOKEN_REGISTRY_ADDRESS`, `CAUSE_CATALOG_ADDRESS`, `CURATOR_REGISTRY_ADDRESS`, `VOTING_SCHEME_ADDRESS`, `TAKEOVER_GOVERNOR_ADDRESS`, `ROTATION_GOVERNOR_ADDRESS` | from `indexerEnv` (`ROTATION_GOVERNOR_ADDRESS` is what turns on live-donation tokens) |
| `services/indexer` | `DATABASE_SCHEMA` | **a new value** (for example `varada_v3`). The old schema indexes different contracts; never reuse it. |
| `apps/web` (`public/config.json` or `NEXT_PUBLIC_*`) | `factoryAddress`, `factoryDeployBlock`, `vaultAddress`, `governorAddress`, `profileRegistryAddress`, `votingSchemeAddress`, `takeoverGovernorAddress`, `curatorRegistryAddress` | from `webConfig` |
| `services/publisher`, SDK, keepers | the same addresses | from `deployments/1.json` and `1-live.json` |

The full variable reference is in [ENV.md](ENV.md).

## Rehearsal results

Recorded on an anvil mainnet fork (block 26358789, chain id 1) on 2026-11-07, at the commit this
document ships with, using fresh throwaway keys for a deployer, an `OWNER` that is a different account
(so the two-step transfer was exercised) and a trader, with real mainnet addresses. Gas is the
receipts' `gasUsed`.

| Phase | Result | Txs | Gas |
| --- | --- | --- | --- |
| Dry run | `Script ran successfully`; `--broadcast` without the phrase reverted `ConfirmationMissing` | 0 | estimate 65.4M |
| Deploy (`runV3`) | all 18 contracts, both hooks mined to the right flags, ownership transfers started; largest tx 7.27M gas | 54 | **49.63M** |
| Configure (`ConfigureRoutes`) | 13 ownership acceptances, WETH, WBTC, AMZNon and SLVon registered with routes and references seeded, fallback cause added and set | 23 | 1.53M |
| Catalogue (`setVersion`, 2 entries) | published | 1 | 0.44M |
| Launches | three weekly tokens (WETH, AMZNon, WBTC quote) at 2.80-2.86M gas each; two live tokens (WETH, WBTC quote) at 2.73-2.75M each | 5 | 14.0M |
| Trades | weekly buys 0.29-0.37M gas; live buys (fee converted to USDC and pushed to the Endaoment org inside the swap) 0.47-0.61M gas | 9 | 4.1M |
| Collect (`collectFees` x3, 8 days later) | LP fees collected and consolidated into the vault | 3 | 1.50M (0.45-0.53M each) |
| Settle (3 tokens: `finalizeEpoch`, `settle`, `distribute`, then `withdrawPlatform`) | no ballots, so the fallback cause won; the donation reached the Endaoment org | 10 | 1.36M (`finalizeEpoch` 81k, `settle` 195k, `distribute` 153k, `withdrawPlatform` 74k) |

Outcome: the vault held 248.45 USDC of consolidated weekly fees after collection; settlement paid
139.16 USDC to the Wikimedia Foundation's Endaoment org (net of Endaoment's own fee) and the live tokens
pushed a further ~299.6 USDC to it in-swap (total org balance 438.77 USDC). No transaction failed.

Findings from the rehearsal that matter in production:

- **Live-mode swaps need `eth_estimateGas`, not a fixed gas limit.** `VaradaLiveHook` reverts
  `InsufficientGas(required, available)` with under `LIVE_GAS_REQUIRED` left at `afterSwap`, and a
  limit set from a simulation that ran with plenty of gas can be too low (the first rehearsal swap
  failed this way with a 810k limit and was fixed by a larger one). Every client that sends a swap on
  a live pool (the web app, bots, the SDK) must estimate gas against the node.
- **The public mainnet RPCs do not keep old state.** A fork pinned to an old block stops working after
  a few minutes; use a paid or private node for rehearsals.

What the rehearsal did **not** cover: the Zama (FHE) vote and tally (a fork has no relayer, so epochs
were settled through the no-ballot fallback), a rotation poll in live mode, the `varada.eth` ENS
pointing step (an ENS owner key), the v3 and v2 route hops (the branches that add them were not on
`main` when this was written), and any of the ten Ondo stocks beyond AMZNon and SLVon.

## Checklist

Before broadcasting:

- [ ] `forge clean && forge build` at the exact commit; commit hash noted (`GIT_COMMIT`).
- [ ] Dry run on a fork succeeded; anvil rehearsal repeated at this commit.
- [ ] Deployer is a fresh key in a keystore or Ledger, funded with 0.15 ETH, and nothing else sends from it.
- [ ] `OWNER` and `PLATFORM_TREASURY` are the intended addresses (read them back from the dry run's manifest).
- [ ] `script/config/mainnet-routes.json` reviewed: every pool id exists and is liquid; nothing in it is a rebasing token.
- [ ] Fallback cause chosen and its Endaoment org address confirmed.
- [ ] Private RPC network ready for launches (a token label can be taken from the mempool otherwise).
- [ ] [Launching without an independent audit](#launching-without-an-independent-audit) read and accepted by the owner.

After broadcasting:

- [ ] `deployments/1-manifest.json` reviewed; sources verified on Etherscan.
- [ ] `OWNER` accepted ownership of all 13 contracts (`pendingOwner` is zero everywhere).
- [ ] Quote assets registered, references seeded, fallback cause set, catalogue published.
- [ ] A small launch and a small buy on each quote asset, then a `collectFees` and a `retry`/`settle` on the first epoch.
- [ ] Indexer on a **new** schema, started at `START_BLOCK`; web `config.json` updated; keepers started.
- [ ] `varada.eth` pointed at the new resolver.
- [ ] Monitoring: alarms on `CuratedPicksUnavailable`, `ConsolidationFailed` events, and held fees that do not shrink.

## Pause and rollback

There is **no global pause switch** in the contracts, and most wiring is immutable, so the controls
are narrow. Know them before you need them.

| Situation | Action | Effect | Rehearsed |
| --- | --- | --- | --- |
| A quote asset misbehaves (paused or depegged Ondo token, drained pool) | `QuoteRegistry.deactivateQuoteAsset(asset)` | no new launch against it; existing pools keep trading and consolidating | unit tests only |
| A route pool is bad (manipulated, illiquid) | the consolidator holds fees rather than selling at a bad price (guards fail closed); `FeeConsolidator.setMaxSlippageBps`, `setMaxDeviationTicks`, `setInSwapBounds` tighten the guards; `QuoteRegistry.setRoute` points the asset at a better pool | held fees convert later with `retry` | guards in tests; route swap not rehearsed |
| A reference is stale after a legitimate move | `FeeConsolidator.setReference` / `seedReferences` | re-anchors the guard | seeding rehearsed |
| A cause turns out wrong | `CauseRegistry.deactivateCause`; set another default with `EpochGovernor.setDefaultCause` | it can no longer win a fallback | not rehearsed |
| An owner key is suspected compromised | `transferOwnership(newOwner)` on every owned contract, then `acceptOwnership()` from the new owner | two-step, so a typo cannot lose the contracts | hand-over rehearsed |
| Stop fee intake into the consolidator | `FeeConsolidator.setSource(hook, false)` | **blunt:** the hooks call the consolidator, which then reverts `NotAuthorized`, so swaps on those pools revert. Liquidity is locked in the locker and cannot be pulled out. Use only as a last resort. | **not rehearsed** |

**Rolling back a deployment.** Before step 5.5 (`varada.eth` pointed) nothing is user-visible, so
abandoning is free: do not point the name, and the contracts sit unused. After it, you cannot
unwind the deployment in place because the contracts are immutable. Repoint `varada.eth` (or the
web app's `config.json`) at the previous resolver and factory if one exists, and leave the new tokens
trading on the contracts they were launched on; their locked liquidity and accrued fees stay where
they are. Fees held by the consolidator can only be recovered by `retry` or the owner's
`rescueExcess` for balances not owed to any token.

## Ethereum site without an indexer (temporary)

If the Ethereum indexer is down (or torn down to save its running costs), the mainnet site can be released
so that it reads the chain directly instead of failing against dead URLs. The app already falls back to
chain reads for the coin list, a coin's page, the current epoch and takeovers; the views that only an
indexer can serve (the 240K-nonprofit cause catalogue, discover, activity and stats) are unavailable in
such a build.

```sh
NO_INDEXER=1 \
SITE_NOTICE="Varada is expanding to Base. This is the Ethereum version; some views are unavailable while we bring everything back online." \
  pnpm --filter @varada/publish release -- --chain 1 --commit R --dry-run     # then without --dry-run
```

`NO_INDEXER=1` replaces `INDEXER_URLS` (naming both is an error) and writes `"indexerUrls": []` to
`config.json`. `SITE_NOTICE` (300 characters at most) becomes `config.json` `siteNotice` and shows as a
banner above the header; unset, there is no banner, so ordinary releases are unchanged. Publishing is the
same as any release: the site feed key signs the feed update and the site postage batch pays for it.

## Launching without an independent audit

The product is deployed without a third-party audit because of time. This is a decision, recorded
here so that nobody reads the deployment as audited.

**What was reviewed.** Three AI-assisted reviews run by the team (core contracts, targeted side
reviews, a full-repository quick scan), covering the contracts at the commits listed in
[SECURITY.md](SECURITY.md), with every confirmed finding fixed. The consolidator's guards, the live
hook's invariants and the fee-split accounting are covered by unit, fuzz and invariant tests, and by
mainnet-fork suites against the real PoolManager, real Ondo tokens and a real Endaoment org. The
sequence above was rehearsed end to end on a fork.

**What was not reviewed.** No independent human audit. The v3 and v2 hops, the new route format and
the script changes in this document were written and rehearsed after the last review pass and were
**not** part of any review. The Zama voting path was not exercised on a fork. There is no bug bounty.

**Mitigations that exist.** Fee conversion fails closed (a failed or guard-violating route holds the
fees; it never sells at a bad price). Quote assets and routes are an owner-controlled allowlist
(`QuoteRegistry`), and a new asset starts only with an owner-seeded reference. Admin contracts are
two-step owned and can move to a multisig. Liquidity is locked at launch. The platform takes 10% of
fees and 90% goes to the winning cause.

**Mitigations to put in place before real money.** A multisig as `OWNER` (not a single hot key); small
size at first (limited quote assets, watch the first epochs by hand); the monitoring in the checklist;
a published statement that the contracts are unaudited; a bug-bounty or disclosure channel
([SECURITY.md](SECURITY.md#reporting-a-vulnerability)); and an independent audit scheduled after
launch. Expect users to read the unaudited status; the web app should say it too.

See [Security and audit coverage](SECURITY.md) for the reviews and the operational requirements the
contracts rely on.

## Base production (8453)

The contracts are deployed and verified on Base (block 57393212; `contracts/deployments/8453.json`,
`8453-live.json`, `8453-manifest.json`). Going live means running the services against them and
releasing a site built for Base. Ethereum mainnet keeps running exactly as today: its services,
its Zama scheme and its coins are untouched by everything below.

**Layout.** The live mainnet indexer and publisher are hand-registered ECS task definitions (never
`cdk deploy` them; the CDK path drops the baked catalogue). Base gets **separate services next to
them**, built the same way:

| | Ethereum (unchanged) | Base (new) |
| --- | --- | --- |
| Indexer | `Varada-dev-Indexer-Service9571FDD8-ZI9ulMNnkI9a`, `https://d37zzxh0cpheuu.cloudfront.net` | `Varada-dev-Indexer-Base` in the same cluster, task family `<mainnet family>-base`, its own schema `varada_base_<tag>` in the same database, own target group + ALB header rule + CloudFront distribution on the same load balancer |
| Publisher | `Varada-dev-Publisher-Service9571FDD8-qwlYdei03X20` (uploads, Zama relayer proxy, x402 facilitator, Arkiv mirror, mainnet keeper) | `Varada-dev-Publisher-Base`: the Noir tally keeper for Base only, no inbound traffic; Arkiv and the facilitator stay on the mainnet service (one writer each) |
| Voting | `ZamaVotingScheme` | `NoirVotingScheme` `0x3371fD6226D48FdD7DC7fa51849386e9933861fF`, key id 1 |
| Site | | the site feed (`varada.eth` on L1 → feed manifest) serves the Base build |

Why separate services: one Ponder process indexes one chain into one schema; a bad Base rollout or
rollback can never stop the Ethereum services (legacy coins keep their indexer and keeper); the
two chains' task revisions never interleave, so each rolls back on its own. The cost is one more
Fargate task per service and a second CloudFront distribution.

All AWS steps run in account `614091683970`, region `eu-north-1`, after the owner has run
`aws login`. Every script has a dry run that makes no AWS, docker, Swarm or chain call.

### Before you start

1. **One clean release commit `R` on `main`** that contains the Base work: the SDK chain support,
   the indexer's chain selection (`CHAIN_ID=8453`), the publisher's Noir tally keeper (with the
   pinned `bb` binary in its image), the web app's Noir ballot adapter, and the launch-format helpers
   (`formatUsdWhole`, `formatUsdPrice`). Without the helpers committed, `main` does not build
   (`review-step.tsx` imports them); `release-site.sh` builds only committed code, so it fails
   rather than shipping a checkout's local edits.
2. **Rehearse on a Base fork** (`packages/sdk/test/noir/base.fork.test.ts` with
   `BASE_FORK_RPC_URL`, the keeper's fork run). Never broadcast a rehearsal.
3. **A Base RPC** for the services that serves `eth_getLogs` over wide ranges (a paid endpoint; the
   public `mainnet.base.org` rate-limits). Several URLs may be comma-separated.

### 1. Owner steps on Base (with the owner's signer, `0x86Ee…ffDE`)

1. **Pre-register the 10 catalogue orgs whose Base Endaoment org id differs** (see
   [Base Endaoment org ids](#base-endaoment-org-ids)). This must happen before any token's epoch or
   rotation round can pick one of them; afterwards it cannot be corrected.
   ```sh
   S=contracts/script/config/base-org-overrides.json
   CR=$(jq -r .causeRegistry $S)
   jq -c '.overrides[]' $S | while read -r o; do
     cid=$(jq -r .causeId <<<"$o"); id=$(jq -r .baseOrgId <<<"$o"); a=$(jq -r .baseOrgAddress <<<"$o")
     ex=$(cast call $CR 'exists(bytes32)(bool)' $cid --rpc-url $BASE_RPC_URL) || { echo "RPC error on $cid; stop"; break; }
     case "$ex" in false) ;; true) echo "skip $cid (exists)"; continue ;; *) echo "unexpected '$ex' for $cid; stop"; break ;; esac
     cast send $CR 'addCause(bytes32,bytes32,address,string)' $cid $id $a "" --rpc-url $BASE_RPC_URL --account <owner>
   done
   # check: orgOf(causeId) returns the Base org id and address for all 10
   ```
   `addCause` itself refuses a pair whose address is not `computeOrgAddress(orgId)`.
   **Done on 2026-11-23** for all 10 (sent from the owner; `orgOf` checked for each).
2. **Fund the keeper signer on Base** (the address of `keeperPrivateKey`, or of
   `baseKeeperPrivateKey` if you use a separate one) with a little ETH for gas; a tally costs about
   2.5M gas, negligible on Base.
3. **Back up the decryptor key** with the 2-of-3 split in
   [NOIR_KEY_CEREMONY.md](NOIR_KEY_CEREMONY.md) and confirm `pubkey --rpc … --key-id 1` prints
   `MATCHES`. Once the secret (step 2) and the split are both verified, destroy the plaintext key
   file (`rm -P ~/.varada/noir-decryptor-base.json`): the key then lives only in Secrets Manager and
   the 2-of-3 shares.

### 2. Secrets

Values never go on a command line or into the repository; work in a private temp directory.

```sh
umask 077; T=$(mktemp -d)
# The Base RPC URL usually carries an API key: read it without echo, so it is in neither shell history nor `ps`.
read -rs "U?Base RPC URL: "; echo; export U
# Indexer: a new JSON secret with the Base RPC (the rollout grants the indexer execution role read access).
jq -n '{baseRpcUrl: env.U}' > $T/base.json
aws secretsmanager create-secret --region eu-north-1 --name varada/dev/base --secret-string file://$T/base.json
# Publisher: add baseRpcUrl and noirDecryptorKey to the existing secret (its role already reads it).
# Note the AWSCURRENT version id first, for a rollback (update-secret-version-stage).
aws secretsmanager describe-secret --region eu-north-1 --secret-id varada/dev/publisher --query 'VersionIdsToStages' > $T/versions.json
aws secretsmanager get-secret-value --region eu-north-1 --secret-id varada/dev/publisher --query SecretString --output text > $T/current.json
jq '. + {baseRpcUrl: env.U}' $T/current.json > $T/with-rpc.json; unset U
pnpm --filter @varada/publisher noir-key secret-json --key ~/.varada/noir-decryptor-base.json --current $T/with-rpc.json --out $T/next.json
# Key names only: every field of current.json must still be there, plus baseRpcUrl and noirDecryptorKey.
diff <(jq -r 'keys[]' $T/current.json) <(jq -r 'keys[]' $T/next.json)
aws secretsmanager put-secret-value --region eu-north-1 --secret-id varada/dev/publisher --secret-string file://$T/next.json
rm -P $T/*; rmdir $T
```

ECS refuses to start a task whose secret references a missing field; the rollout script checks the
fields exist (it reads only the key names) before it registers anything. `--no-secret-read` skips
that read for operators who must never fetch a secret value; a missing field then fails at task
start and the circuit breaker rolls back.

**As deployed (2026-11-24):** everything Base needs is in its own secret `varada/dev/base`
(`baseRpcUrl`, `noirDecryptorKey`, `baseKeeperPrivateKey`); `varada/dev/publisher` was neither read
nor changed. The Base keeper signs with its own key (`0xc10cE771a37Fb7779EB820A9419dA5096a0124c0`,
funded with 0.005 ETH), not the mainnet keeper's. `baseRpcUrl` is the public list
`mainnet.base.org, base-rpc.publicnode.com, base.drpc.org` until a paid endpoint replaces it (a new
secret version and a new task revision). The publisher runs on ARM64 (`--arch arm64`): the pinned
x86 `bb` binary needs CPU features that emulated builds lack, and the native arm64 one is
smoke-tested in the build. The commands used:

```sh
node infra/scripts/base-rollout.mjs indexer --commit R --secret varada/dev/base --no-secret-read
node infra/scripts/base-rollout.mjs publisher --arch arm64 --commit R --secret varada/dev/base \
  --keeper-key-field baseKeeperPrivateKey --no-secret-read --indexer-url https://<base-indexer>
```

### 3. Indexer

```sh
node infra/scripts/base-rollout.mjs indexer --dry-run --commit R      # review the env diff and the plan
node infra/scripts/base-rollout.mjs indexer --commit R
```

The real run: checks the account; reads the live mainnet service and task definition; builds
`varada-dev-indexer:<R12>` from a clean worktree at `R` and the `<R12>-catalog` layer with
`.catalog/build-v2` at `/catalog` (refusing a catalogue whose root differs from the Base
`CauseCatalog`'s latest root, `0xc7c13b79…1e91`); smoke-tests and pushes it; checks `varada/dev/base`
and grants the execution role read access to it (inline policy `VaradaBaseSecretRead`); registers
`<family>-base` with `CHAIN_ID=8453`, the record's `START_BLOCK` and addresses,
`DATABASE_SCHEMA=varada_base_<R12>_catalog` and `PONDER_RPC_URL_8453` from `baseRpcUrl`, with
every Ethereum address and block removed (`ETH_RPC_URL` is kept from mainnet: the Base indexer
resolves ENS names on Ethereum through it, so it must stay an Ethereum RPC); creates target group `varada-indexer-base`
(health check copied, `/ready`), an ALB rule (priority 10 or the next free one) that forwards only
requests carrying a fresh `X-Varada-Origin` token, and a CloudFront distribution copied from the
mainnet one with that token; and creates `Varada-dev-Indexer-Base` (or updates it on later runs).
It prints the Base indexer URL (`https://<id>.cloudfront.net`). The Base services run one task at
a time (`maximumPercent=100`, `minimumHealthyPercent=0`): a deploy stops the old Base task before
starting the new one, so the shared database never holds two Base Ponder pools next to mainnet's,
and two keepers never race. A re-run at the same image (an env-only change) needs a fresh
`--schema`; the script refuses to reuse the running task's schema.

Wait for the backfill from block 57393212 (the ALB sends traffic only once `/ready` answers; the
grace is one hour):

```sh
curl -fsS https://<base-indexer>/health; curl -fsS -o /dev/null -w '%{http_code}\n' https://<base-indexer>/ready
curl -fsS -H 'Origin: https://varada.eth.limo' -D- https://<base-indexer>/api/stats | grep -i access-control
```

CORS origins are copied from the mainnet task (the same site origins).

### 4. Publisher keeper

```sh
node infra/scripts/base-rollout.mjs publisher --dry-run --commit R --indexer-url https://<base-indexer>
node infra/scripts/base-rollout.mjs publisher --commit R --indexer-url https://<base-indexer>
```

It builds and smoke-tests the publisher image (`/health` must answer locally), registers
`<family>-base` with the Base addresses, `INDEXER_URL`, `BASE_RPC_URL` from `baseRpcUrl` (the
keeper's Base RPC; `ETH_RPC_URL` stays the mainnet task's Ethereum RPC),
`NOIR_DECRYPTOR_KEY` from `noirDecryptorKey`, `KEEPER_PRIVATE_KEY` from `keeperPrivateKey`
(`--keeper-key-field baseKeeperPrivateKey` for a separate signer), no Zama variables,
`ARKIV_ENABLED=false`, `X402_FACILITATOR_ENABLED=false`, keeper tuning for 45-minute epochs
(`KEEPER_LOOKBACK_EPOCHS=16`, 12 hours past `tallyGrace` and `settleGrace`;
`KEEPER_MAX_TX_PER_RUN=60`; `KEEPER_INTERVAL_SECONDS=120`; `KEEPER_IDLE_EPOCHS=8`; `--set` overrides
them) and **`KEEPER_DRY_RUN=true`**, and creates
`Varada-dev-Publisher-Base` without a load balancer. Watch its log: it should open, plan and log
each Base poll's tally without sending. The script refuses an `--indexer-url` whose `/api/chain` does not answer chain 8453 (the mainnet
indexer's URL, for example); `release-site.sh` checks every `INDEXER_URLS` entry the same way. Then
switch it on (same image, new revision):

```sh
node infra/scripts/base-rollout.mjs publisher --commit R --indexer-url https://<base-indexer> --live-keeper
```

### 5. Site

`varada.eth` stays on Ethereum L1, and its contenthash stays the site feed manifest
(`0x1e617ecf…bdd5bf`), so moving the site to Base needs **no chain transaction**: a new release is
built from the Base record and the feed is pointed at it.

```sh
# Dry run: clean worktree at R, the Base record of R, production config.json, no upload.
INDEXER_URLS=https://<base-indexer> PUBLISHER_URL=https://d3jdiu9b3lpnok.cloudfront.net \
  SWARM_GATEWAY_URL=https://dxi0uw9u68kws.cloudfront.net \
  pnpm --filter @varada/publish release -- --chain 8453 --commit R --dry-run
# Note the current feed reference for the rollback, then release (site Bee node and its batch):
node packages/publish/bin/varada-publish.mjs feed-read --owner 0xe896ecbefb0ef3592ecb6b970634ff32b671f4cd
BEE_URL=<site node> BEE_POSTAGE_BATCH_ID=<site batch> INDEXER_URLS=… PUBLISHER_URL=… SWARM_GATEWAY_URL=… \
  pnpm --filter @varada/publish release -- --chain 8453 --commit R
```

The release writes `NEXT_PUBLIC_CHAIN_ID=8453`, the Base addresses (the Noir scheme among them),
Base private-RPC defaults and no Zama relayer, both into the build env and into the exported
`config.json` (which overrides the build env at runtime; the repository's copy points at
localhost). It refuses missing or local service URLs, refuses `ZAMA_RELAYER_URL` on Base, uploads
non-deferred and moves the feed only once the release is retrievable. Uploads stay on the mainnet
publisher (Swarm is chain-independent). `--chain 1` still builds the Ethereum site from `1.json`,
for example as a separate pinned reference for the legacy coins.

Then check `https://varada.eth.limo` serves the new build (it reads chain 8453 and the Base indexer)
and cast a test ballot on a Base token: it must encrypt to the poll's pinned key without any
relayer, and the keeper must tally it after the vote window.

### Rollback

Each piece rolls back on its own; Ethereum is never involved.

| What | How | Effect |
| --- | --- | --- |
| Site | `SITE_FEED_PRIVATE_KEY=$(cat ~/.varada/site-feed.key) BEE_POSTAGE_BATCH_ID=<site batch> node packages/publish/bin/varada-publish.mjs feed-update --ref <previous release> --execute` (the reference noted before the release; never type the key inline) | the previous site again; no chain transaction |
| Base keeper | `aws ecs update-service … --service Varada-dev-Publisher-Base --task-definition <previous revision>`, or `--desired-count 0` | no tallies meanwhile: epochs fall back to the default cause after `tallyGrace` (7200 s), rotation rounds keep the current cause, a late proof is still accepted for any poll not yet final |
| Base indexer | `update-service … --service Varada-dev-Indexer-Base --task-definition <previous revision>` | the previous revision reads its own schema, which is still there: drop an old `varada_base_*` schema only after its successor is stable |
| Everything on Base | both Base services to `--desired-count 0`; optionally delete the Base CloudFront distribution, ALB rule and target group | the contracts are immutable and keep working on chain; fees accrue and are distributed later |
| Decryptor key | [NOIR_KEY_CEREMONY.md](NOIR_KEY_CEREMONY.md), rotation and recovery | |

### Base Endaoment org ids

The catalogue (one Merkle root for every chain) carries each org's default Endaoment org id, the
EIN without a dash. On Base, Endaoment's own deployments of 10 large orgs use the EIN **with** a
dash, so `computeOrgAddress(catalogue orgId)` is a different address from the org Endaoment lists
on Base. Checked on Base (read-only) and on a local Base fork on 2026-11-23:

- `CauseRegistry.materialize` and `DonationDistributor.distribute` use `computeOrgAddress(orgId)`
  of the stored org id, and `deployOrgAndDonate` when it has no code. Endaoment's factory deploys
  any org id permissionlessly, and the result is an **active** entity in Endaoment's registry with
  the same implementation (fork: `deployOrgAndDonate(NPR dashless)` created
  `0x58EC5c93…752A`, active, `orgId` = the dashless EIN, 4.925 of 5 USDC credited after
  Endaoment's fee).
- For 6 of the 10 the dashless contract already exists on Base (deployed by a third party through
  the permissionless `deployOrg`, e.g. The Nature Conservancy's `0xC6285C18…304b` at block
  51408898), active, with 0 USDC; for Turtle Island, NPR, St. Jude and North Shore Animal League it
  does not exist yet, and a win would create it. Either way the donation reaches a real Endaoment
  org contract for the right EIN, but **not** the one Endaoment's API lists for Base, which holds
  that org's other Base donations. Whether Endaoment's back office grants out of the second
  contract without manual reconciliation is not visible on chain.
- `updatePayout` cannot repair a cause after the fact: it checks the new address against the
  stored (dashless) org id and reverts `OrgAddressMismatch`.

**Mitigation, with the deployed contracts only:** the owner pre-registers each catalogue cause id
(`keccak256(abi.encode(catalogue orgId))`) with the Base org id and address through
`CauseRegistry.addCause` (step 1 of the owner steps). `materialize` then finds the cause existing
and leaves it alone, the governors keep counting votes under the catalogue cause id, and the
distributor and the live vault pay `orgOf(causeId)`, the Base org Endaoment lists. Proven on the
fork for The Nature Conservancy: after `addCause`, `materialize(dashless)` from the epoch governor
left `orgOf` at `0x522F0aE7…7085`, and `computeOrgAddress(stored org id)` equals it, so the
distributor's check passes. The ids are in `contracts/script/config/base-org-overrides.json`:

| Org | Catalogue cause id (`causeIdOf(orgId)`) | Base org id (`chainOrgId`) | Base org address |
| --- | --- | --- | --- |
| The Nature Conservancy | `0x3ff2d6c848852de6ff480115649560c15a82555ff60b9a8d73d076db47645a10` | `0x35332d3032343236353200000000000000000000000000000000000000000000` | `0x522F0aE72d193c19E57ca411A9dEC720CF097085` |
| American Friends of The Ocean Cleanup, Foundation | `0x740ad4eb2fb4aa6fad51c3674f11cc40af3b04d2f2454db91c6605c77e0f02d2` | `0x38312d3531333233353500000000000000000000000000000000000000000000` | `0xDeB4243B59451233Ac89987fF57428bE4EEd064B` |
| TURTLE ISLAND RESTORATION NETWORK (TIRN) | `0x3e3fa928f29594fcfbfb1724c1a4ea579e0fabe89582b2108cf2240a3623e8ea` | `0x39312d3138313830383000000000000000000000000000000000000000000000` | `0xD24B914517CB77BF94c94F918911d6F50Cf94a8a` |
| Clean Air Task Force Inc. | `0x954d67f0dd67e607d70a3b5659619646f5a1ad53d13199ee65c87a434c741e7b` | `0x30342d3335313235353000000000000000000000000000000000000000000000` | `0xb8D64FD3814ee43d961e259D8d1448d9b30dE54c` |
| National Public Radio, Inc. | `0x4114b247849c26dbf3ad6592a766c4a413bacff13596084b586067170a9e011d` | `0x35322d3039303736323500000000000000000000000000000000000000000000` | `0x69D68d5118Fc6FAC79d5D1c9c1EF5515dd4aa1d2` |
| Feeding America | `0xbcea3737981b6226638b9c71d04498addd0248f7489b2e9844e952faa1fa73f7` | `0x33362d3336373335393900000000000000000000000000000000000000000000` | `0x720085702E0c21333B7deC8E7DA7ba3c82342c4f` |
| World Central Kitchen, Inc. | `0xaa484c7e2ce0b25b4f8b893290bdf61ec5ad1dd5eeee91609c7be436c78b66e4` | `0x32372d3335323131333200000000000000000000000000000000000000000000` | `0x54B85539A40e166702C584f13c50787E6Ea6Af71` |
| St. Jude Children's Research Hospital | `0x49e3df11cec490854dac51bbdc69d29a153eaf2b7954c9c3afd1f1c1b8151519` | `0x33352d3130343435383500000000000000000000000000000000000000000000` | `0x9B7791965FDacD44c857B46E62607B0fb46194a9` |
| Freedom of the Press Foundation | `0x9e8896fd1f0e1eae3f19bb81bc647f3e7c48514fed2dd588e3108a64fb90c078` | `0x34362d3039363732373400000000000000000000000000000000000000000000` | `0x0c22a1cb120F7E4570e33b3E00c739E21285a423` |
| North Shore Animal League America | `0x0d8340e9bb1a2382dd01cf590ad74f4a21aa2a8a45a1fbd7658574fb7bfdabf0` | `0x31312d3136363638353200000000000000000000000000000000000000000000` | `0x28eB1F33E3caDB51c40f9afAba4DB6d38F92E002` |

The alternative, `blockOrg(catalogue orgId)` for each, also prevents a payment to the second contract, but then those orgs can never win on Base. Agent gifts (`AgentVault`, not deployed on Base) take an org id directly: curators on Base must use the Base org id for these 10.
