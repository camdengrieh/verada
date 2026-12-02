# Changelog

All notable changes to Varada are recorded here, in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. The log starts on 2026-11-07.

## Unreleased

### Added

- Base (chain 8453) next to Ethereum: the same contracts deployed with `NoirVotingScheme`, SDK chain support and deployment records, the indexer on Base (chain from `CHAIN_ID`), the keeper driving Noir polls, a site build that runs on the configured chain, a per-chain site release from a clean worktree (Base by default) and a Base rollout for the AWS services.
- Noir voting scheme for Base: ballots encrypted in the browser (noir_js in a worker), a Poseidon2 ballot chain, a batched UltraHonk tally proof, a decryptor key ceremony tool and a rotation runbook ([design](docs/design/noir-voting-scheme.md), [key ceremony](docs/NOIR_KEY_CEREMONY.md)). Ethereum keeps the Zama scheme.
- Zama relayer proxy in the publisher, so browsers can encrypt ballots on Ethereum.
- ETH/USD price in the indexer API: Discover sorts "raised" in USD and stats report `ethUsd`.
- Charity names for cause ids on ballots, and each coin's ballot state on Discover and the token page.
- A release mode for an Ethereum site without an indexer (`NO_INDEXER=1`) and a site notice banner (`SITE_NOTICE`), described in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md#ethereum-site-without-an-indexer-temporary).
- Connection settings in the privacy pill: add your own RPC endpoints, choose the anonymizing network, or switch to "Direct to my RPC", so the app keeps working if the default private network or public RPCs go down.

### Changed

- The cause catalogue harvest crawls the unfiltered search, so orgs with no NTEE code are catalogued.
- README, the Noir design status and the layout tables describe both chains.

### Removed

- Unused code: the `UsdEquiv` component, `useTokenLabel`, `categoryLabel`, `ORG_CHAIN_IDS`, the deprecated `ENS_REGISTRY` (`@varada/publish`) and `mainnetDeployment` (`@varada/sdk`).

### Fixed

- Varada API (indexer) requests that the user routes through the anon network now fall back to direct requests while the network is unavailable, with a note in the privacy panel, instead of leaving the app without data.
- The privacy pill now reports the private RPC as failed when its reads stop completing (three in a row), so Retry and the direct opt-in for public data appear, and Nox fails over once to Nym unless you chose the network.
- Market data: buys are indexed, untraded pools are priced from their launch price, and market cap is always in USD.
- Discover "raised for causes" counts live credits waiting to go out, not only weekly deposits.
- Ballots name all 32 options: catalogue name lookups are split under the indexer's URL limit.
- Keeper: bounded step backoff, a reorg margin on the ballot scan, RPC timeouts, and an unparsable Noir decryptor secret only turns proving off.
