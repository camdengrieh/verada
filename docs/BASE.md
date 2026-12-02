---
title: Ethereum and Base
description: How Varada runs on two chains: what differs per chain (voting scheme, routes, Endaoment ids, RPC needs), how the code and the site release select a chain, and what is and is not covered.
---

# Ethereum and Base

Varada's contracts run on two production chains: **Ethereum mainnet (1)** and **Base (8453)**. The
same Solidity sources are deployed on both. What changes is the private-ballot scheme, a few
chain-specific routes and ids, and the services and the site build that point at a chain.

| | Ethereum (1) | Base (8453) |
| --- | --- | --- |
| Deployment record | `contracts/deployments/1.json` (+ `1-live.json`, `1-manifest.json`) | `contracts/deployments/8453.json` (+ `8453-live.json`, `8453-manifest.json`) |
| First block of the deployment | 26359850 | 57393212 |
| Voting scheme | `ZamaVotingScheme` (FHE through the Zama relayer) | `NoirVotingScheme`, key id 1 (browser-side ECDH ballots, batched UltraHonk tally proof) |
| Why that scheme | Zama's FHE stack runs on Ethereum | Zama does not run on Base, so the ballots use our own [Noir circuits](design/noir-voting-scheme.md) |
| Vote status | Zama integration is not complete: access still has to be granted on Zama's side | Implemented and deployed; not independently audited |
| Quote routes | quote assets and routes set by `ConfigureRoutes` | v3-hop routes configured by `ConfigureBaseQuotes` from `contracts/script/config/base-routes.json` |
| Endaoment org ids | the catalogue ids | 10 catalogue orgs have a different Base id: pre-registered with `CauseRegistry.addCause` from `contracts/script/config/base-org-overrides.json` |
| Log reads | any `eth_getLogs` RPC | an RPC that serves `eth_getLogs` over wide ranges (the public `mainnet.base.org` rate-limits) |
| ENS (`varada.eth`, `<coin>.coin.varada.eth`, `<org>.org.varada.eth`) | native | stays on Ethereum: `varada.eth` is resolved on L1 for every site build, and the Base indexer reads donor names through an Ethereum RPC (`ENS_RPC_URL`) |

Epoch lengths are owner-set on chain, per deployment ([TIMING.md](TIMING.md)). The default is 7 days;
the live deployments run 45-minute epochs.

## One chain per site build

A static site build serves **one** chain, set by `NEXT_PUBLIC_CHAIN_ID` at build time (and `chainId` in
the exported `config.json`). `varada.eth` resolves, through its contenthash, to a Swarm feed, and the
feed points at **one** release at a time. Both chains' contracts are live at once, but the site that
`varada.eth` serves shows one of them. Pointing the feed at another release needs a Swarm feed update
and no chain transaction ([Base production, step 5](DEPLOYMENT.md#5-site)).

## How the code selects a chain

- **SDK** (`packages/sdk`): `SUPPORTED_CHAIN_IDS`, `getChainConfig(chainId)` and `getDeployment(chainId)`
  return the addresses, the third-party contracts (USDC, WETH, Uniswap, Endaoment) and the deployment
  record of a chain. `DEFAULT_VOTING_SCHEME` is `zama` on 1 and `noir` on 8453; `votingSchemeOf` reads
  the record's own answer. The unparameterised exports (`CHAIN_ID`, `chain`) still describe Ethereum.
- **Web app** (`apps/web`): `src/lib/app-chain.ts` turns the configured chain id into the viem chain,
  explorer, third-party addresses, swap hubs, public RPCs and voting scheme kind. The vote adapter is
  `zamaVoteAdapter` or `noirVoteAdapter` (`src/lib/vote-adapter.ts`); Noir ballots are built in a Web
  Worker (`src/lib/noir/`). See the [web README](../apps/web/README.md#voting).
- **Indexer** (`services/indexer`): one process indexes one chain into one schema, chosen with
  `CHAIN_ID` and `PONDER_RPC_URL_<id>`; `deployment-env --chain 8453` prints the contract addresses.
  See the [indexer README](../services/indexer/README.md).
- **Publisher** (`services/publisher`): the Noir tally keeper runs for Base only. The Zama relayer
  proxy, uploads, the x402 facilitator and the Arkiv mirror stay on the mainnet service.
- **Release tooling** (`packages/publish`): `release --chain 1|8453` builds the site from that
  chain's record. `release-config.ts` enforces the pairing (a Base record must carry the Noir fields; an
  Ethereum record must be Zama) and refuses `ZAMA_RELAYER_URL` on a Base release.

## Services

Each chain has its own indexer and keeper, so one chain's rollout or rollback never touches the other.
The live mainnet services are hand-registered ECS tasks; `infra/scripts/base-rollout.mjs` clones them
into separate `-Base` services (`Varada-dev-Indexer-Base`, `Varada-dev-Publisher-Base`). The full
runbook, secrets, rollback and the Endaoment org-id mitigation are in
[Base production](DEPLOYMENT.md#base-production-8453).

## Running without hosted services

Every site build can read the chain directly when the indexer is unreachable: the coin list, a coin's
page, the current epoch and takeovers work, while the views that only an indexer serves (the cause
catalogue, discover, activity and stats) are unavailable. A release can say so explicitly with
`NO_INDEXER=1` and a `SITE_NOTICE` banner
([Ethereum site without an indexer](DEPLOYMENT.md#ethereum-site-without-an-indexer-temporary)).
On Base, the same reads need an RPC that serves wide `eth_getLogs` ranges.

## Trust and audit status

- The Noir scheme and its circuits are **not independently audited**. A single keeper holds the
  decryptor key, so it can read ballots; a 2-of-3 Shamir backup protects against losing the key
  ([NOIR_KEY_CEREMONY.md](NOIR_KEY_CEREMONY.md)). The tally itself is checked onchain by a proof, which costs about 2.5M gas per tally transaction.
- The security reviews recorded in [SECURITY.md](SECURITY.md) ran before the Base and Noir work; they
  do not cover it.
- Ethereum voting depends on Zama: until the integration is complete, treat Ethereum votes as
  unfinished.

## Related

- [DEPLOYMENT.md](DEPLOYMENT.md): Ethereum deployment and the Base go-live runbook.
- [design/noir-voting-scheme.md](design/noir-voting-scheme.md): the Base voting scheme.
- [NOIR_KEY_CEREMONY.md](NOIR_KEY_CEREMONY.md): decryptor key generation, backup and rotation.
- [ENV.md](ENV.md): per-component variables, including the Base ones.
- [PRIVACY.md](PRIVACY.md): what each component can see.
