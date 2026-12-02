# Privacy and CROPS

Varada aims to meet the Ethereum Foundation's CROPS properties: **C**ensorship resistance,
**O**pen source, **P**rivacy and **S**ecurity. This document covers how the web app keeps what a
user looks at private, what it cannot protect, and where each CROPS property stands today.

## Private RPC (anon-rpc)

Every chain read the web app makes goes through [anon-rpc](https://github.com/ethereum/anon-rpc).
anon-rpc runs an anonymizing network client inside a sandboxed worker in the browser, and the app
sends its RPC requests through that client. The default client is the Nym mixnet; Hisoka's Nox
mixnet and Tor are a configuration switch.

### What it protects

When a user views data tied to their address, such as a portfolio, donations made or votes cast:

- **The RPC provider never sees the user's IP address.** Requests leave the mixnet from an exit
  node, so the provider sees the exit's address, not the user's.
- **Varada never sees the request at all.** Account data is read from the chain in the browser,
  never from the Varada indexer, and the web app never sends a user's address to Varada servers.
- **A user's accounts cannot be linked to each other through their queries.** Each address gets
  its own random isolation key, which asks the network to keep that address's traffic unlinkable
  from other addresses' traffic. Keys exist only in memory and change on every page load.
- **Account queries never fall back to a direct connection.** If the anonymizing network is down,
  account data does not load. The user can choose to load *public* data (token lists, epochs)
  directly, but that choice never applies to account-scoped requests.

Without this, an RPC provider (Infura, Alchemy or a public endpoint) could record "IP X looked up
the donations and votes of address Y". Over time that ties a person's location and identity to
their whole on-chain history.

### How it works

| Piece | Where | Role |
|---|---|---|
| `src/lib/private-rpc.ts` | `PrivateRpc` | Owns the anon-rpc worker, isolation keys, fail-closed policy and the viem transport. |
| `src/lib/account-reads.ts` | `createAccountClient` | The only sanctioned way to read address-keyed data. |
| `src/lib/wagmi.ts` | wagmi transport | wagmi reads go through the private RPC, isolated under the connected account. |
| `src/lib/chain-reads.ts` | `createChainClient` | Public-scope chain reads (the indexer fallback). |
| `src/components/privacy-status.tsx` | header | Shows connection state, allows a retry, and lets the user route indexer traffic privately too. |
| `src/components/connection-settings.tsx`, `src/lib/effective-rpc-config.ts` | header, Connection settings | The user's own RPCs, network choice and direct mode, applied on top of the build's config. |

The harness checks the worker bundle against a keccak256 hash pinned in an on-chain specifier
contract, and only then runs it. The worker runs in a Web Worker inside a null-origin iframe with
no access to the page, cookies, storage or keys.

Configure it in `config.json` under `privateRpc`, or with the `NEXT_PUBLIC_ANON_RPC_NETWORK` and
`NEXT_PUBLIC_PRIVATE_RPC_URLS` variables:

```json
{
  "privateRpc": {
    "network": "nym",
    "rpcUrls": ["https://ethereum-rpc.publicnode.com", "https://ethereum.reth.rs/rpc"]
  }
}
```

For Nox, set `"network": "nox"`. For Tor, set `"network": "tor-js"` and give a `workerConfig` with
`gateways`; run your own gateway, the published one is a demonstration.

Nox's specifier contract lives on Sepolia (Hisoka has not published a mainnet one yet), so for Nox
the bootstrap read goes to a public Sepolia RPC (`bootstrapRpcUrl` overrides the built-in list),
while the anonymized reads themselves still go to the app chain's RPCs above. The app refuses to
start a worker when the bootstrap RPC serves a different chain than the specifier's.

**On Base** (`chainId: 8453`, or `NEXT_PUBLIC_CHAIN_ID=8453` at build time) the anonymized reads go
to Base RPCs: by default `https://mainnet.base.org`, `https://base-rpc.publicnode.com` and
`https://base.drpc.org` behind any `rpcUrl`/`rpcUrls` you set. The Nym and Tor specifiers still live
on Ethereum, so their one direct bootstrap read goes to Ethereum's public RPCs (not to the Base
list, which would serve the wrong chain); `bootstrapRpcUrl` overrides it as before. Those Base
endpoints answered `eth_chainId` directly when chosen (2026-11-23); whether each also accepts Nym
exits has not been measured yet, which is why there are three.

### Measured cost

Measured in Chrome on 2026-11-05 through Nym:

- The worker was ready about 8 seconds after start.
- Each `eth_blockNumber` took about 6 seconds.

`ethereum.reth.rs` and `publicnode.com` answered. Llamarpc (HTTP 525) and Cloudflare refused
mixnet traffic. The app batches JSON-RPC calls and lists several RPCs for failover. The worker
starts on the first chain read, or straight away once a wallet connects.

Measured in headless Chrome on 2026-11-07 through Nox (`pnpm --filter @varada/web check:private-rpc`):

- The worker was ready about 11 seconds after start: specifier read on Sepolia, a 650 KB bundle
  from Hisoka's resolver, hash verified, three anchors dialled over KPS.
- In the anon-rpc demo on the same network, the first `eth_getBalance` took about 4 seconds and
  later ones about 1.5 seconds. After roughly 90 seconds the only exit offering TLS tunnels timed
  out, was skipped for 10 minutes, and every read failed with "No exit offers TLS tunnels" until
  then. The Nox testnet has few tunnel exits today. While it is down, account reads fail closed by
  design and the user can load public data directly. `workerConfig: { "tls": "preferred" }` would
  fall back to plaintext at the exit, which lets the exit read the request, so it is not the default.
- A worker that started but whose reads fail (rejected, or no answer within 40 s) is reported as
  failed after three consecutive failures, so Retry and the direct opt-in for public data appear.
- Nox fails over once per page load to Nym when that happens, unless the user chose the network in
  Connection settings. If Nym does not connect either, the status stays failed.

### Verified end to end (headless Chrome, 2026-11-07)

`pnpm --filter @varada/web check:private-rpc` (worker boot, no wallet) and
`pnpm --filter @varada/web check:private-rpc-session` (an injected EIP-6963 wallet with a fresh
random key, walks `/`, `/causes/`, `/governance/`, `/launch/`, `/agent/`, logs every request and
searches URLs, bodies and headers for the address as checksummed, lower case, bare and 32-byte
padded hex). Run against `next dev`:

| Check | Result |
| --- | --- |
| Nox (`NEXT_PUBLIC_ANON_RPC_NETWORK=nox`): pill reaches "Private RPC on · Nox mixnet" | Yes, 16 to 27 s after load (wallet connected / switch on) |
| Nym (default) | Yes, 92 s on a loaded machine. Besides the RPC and the jsdelivr bundle, the worker reads the Nym validator API (`validator.nymtech.net`) directly: that reveals this IP is starting a Nym client, nothing more |
| Tor (`tor-js`) without `workerConfig.gateways` | Pill "Private RPC failed" after 16 s, fails closed. A working Tor run needs a gateway we do not operate: not verified |
| Bootstrap RPCs unreachable | Pill "Private RPC failed", "Load public data directly" offered; no direct mainnet RPC request before the opt-in; after it the note "Public data is loading directly for this visit. Account data still only loads privately." shows |
| Viewer address in any request, Nox and failed-bootstrap runs | 0 of 205 and 0 of 227 requests. Hosts contacted: the app, the indexer, the Sepolia bootstrap RPCs, the worker bundle host |

Not covered by these runs: a full swap and vote on a mainnet fork. The environment has no upstream
RPC key, so the chain contracts cannot be reached, and traffic inside the mixnet is encrypted so a
network log cannot show what the exit sends. The swap balance, allowance and Ondo reads are covered
by unit tests (`use-swap`, `connected-trade-panel`) and by code reading: every address-keyed read
goes through `createAccountClient`. Transactions go through the wallet's RPC (see below).

### What it does not protect

- **Transactions.** Votes, launches and donations are signed and broadcast by the user's wallet
  through the wallet's own RPC, which this app does not control. That RPC sees the signed
  transaction and the user's IP. Users who want this hidden should set a private or
  Tor-routed RPC in their wallet.
- **On-chain data is public.** anon-rpc hides who is asking, not what is on-chain. A ballot's
  voter and weight are public; the choice is encrypted (Zama FHEVM on Ethereum, the Noir scheme on
  Base, both through `IVotingScheme`) and only per-option totals are ever published. With very few
  voters the totals can still reveal a choice.
- **The Zama relayer (Ethereum only).** Encrypting a ballot fetches the FHE public key and an
  input proof from Zama's relayer directly (the SDK has no fetch hook, so this cannot go through
  anon-rpc). The relayer sees the IP, the scheme address and the voter address, never the choice.
  Operators can put a proxy in front with `zamaRelayerUrl`. A Base build never contacts it.
- **The Noir decryptor key holder (Base).** See [Ballots on Base](#ballots-on-base-noir) below: the
  holder of the poll's key can read individual choices.
- **The bootstrap read.** A few direct calls read the specifier contract (on Sepolia for Nox,
  mainnet for Nym and Tor), and the worker bundle is downloaded from the specifier's resolver.
  These reveal only that this IP is starting an anon-rpc worker.
- **The worker itself.** The worker sees every read it carries, and it could lie or drop requests.
  Trust rests with whoever controls the specifier contract (the Nym project for the default Nym,
  Hisoka for Nox).
  The pinned hash makes that code auditable and stops silent substitution.
- **Site delivery.** The ENS or Swarm gateway that serves the page sees the page load. Token
  logos and asset packs (such as stock logos) load from the configured Swarm read gateway, which
  sees which images a page shows, never a wallet address.
- **Indexer traffic, unless routed.** Public pages read the Varada indexer directly by default.
  The indexer sees the IP and which token pages were viewed while serving the request, but never
  a wallet address, and it keeps no access logs. Users can
  turn on "Also route Varada API requests" to hide their IP from Varada as well.

- **When the anon network is down, Varada API requests go direct.** Indexer and catalogue requests never carry a wallet address, so while the private RPC is failed (or direct mode is on) they are sent directly, and a routed request that fails is retried directly once. The privacy panel says so while it happens ("Varada API requests are loading directly while … is unavailable"). Chain reads are unaffected: account-scoped reads still fail closed.

### Ballots on Base (Noir)

On Base the governors use `NoirVotingScheme` (design: `docs/design/noir-voting-scheme.md`). The
deployment record decides the scheme (`contracts/deployments/8453.json` carries the Noir fields;
`votingScheme` in `config.json` overrides), so Ethereum keeps Zama unchanged.

What happens when a holder votes on Base (`src/lib/vote-adapter.ts` `noirVoteAdapter`,
`src/lib/noir/`):

1. Two reads, through the private RPC under the voter's own isolation key (account scope, so they
   fail closed): the poll id and the key the poll pinned when it opened (`tallyCursor(...).keyId`,
   then `keys(keyId)`). The app recomputes the poll id from public values
   (`keccak256(chainid, scheme, governor, token, scope) mod r`) and refuses to vote if the chain
   answers something else.
2. In a Web Worker, the browser draws a fresh ephemeral scalar from `crypto.getRandomValues`,
   encrypts the choice to that key, bound to the poll and to the voter's address, and executes the
   ballot circuit with noir_js (the circuit also checks the choice is in range). The result is
   checked against an independent TypeScript encryption. By default the worker also proves the
   ballot circuit with bb.js and verifies the proof, as a self-check of the build: the proof never
   leaves the browser (`noirBallotProof: false` in `config.json` skips it).
3. The voter's wallet sends `castBallot(governor, token, scope, abi.encode(ex, ey, c))`, 96 bytes.

What leaves the browser for a Base ballot: the two reads above, and the static files of this site
(the circuit `noir/ballot.json`, the 8,193-point slice of Aztec's Ignition CRS `noir/ballot-srs.json`
that bb.js needs, and the noir_js and bb.js chunks), all from the same gateway that serves the
page. **No relayer, key server or CDN is asked**: bb.js would by default fetch a 64 MB CRS from
Aztec's CDN, and the app supplies the slice itself instead. Nothing is stored; the ephemeral scalar
stays inside the worker.

Trust model (design section 6, launch level **L0, single key**): the platform keeper holds the
decryptor key. It can decrypt every ballot under that key, so it learns individual choices and
the counts of outcome polls, which Zama hid from everyone. It **cannot** forge a result: the
contract accepts a tally only with a proof (checked by the deployed `TallyVerifier`) that binds
the key, every recorded ballot in order, the weights and the counting rules. A ballot copied by
another address, or replayed into another poll, decrypts to nothing. If the keeper never posts,
each governor's fallback applies (the epoch goes to the default cause after `tallyGrace`). Keys
are rotated per period with `addKey` + `setDefaultKey` (an open poll keeps the key it pinned) and
old keys are destroyed once their polls are tallied, which bounds a later key compromise to open
polls. L1 (t-of-n custody) and L2 (MPC proving, where no operator sees a choice) need no contract
change.

Other limits: a lying RPC (or worker) could return a key the attacker controls; the poll-id check
does not catch that, the pinned key comes only from the chain read. As with every other read, the
mitigation is a trusted or second RPC (see Security below).

Measured on an M3 laptop, bb.js WASM on 1 thread (a static gateway gives no SharedArrayBuffer):
in headless Chrome on the static build (`test/fork/noir-browser.fork.test.ts`) a first ballot
takes 1.1–1.6 s (executing the circuit 130–195 ms, proving 0.86–1.19 s with bb.js start-up,
verifying 0.1 s) and later ones 0.9–1.3 s. The first ballot downloads 9.2 MB (4.8 MB gzipped) of
same-site files with the self-check proof on, about 4.4 MB without it. A phone is several times
slower; `noirBallotProof: false` leaves only the circuit execution.

### Your own RPC and the walk-away test

The app must keep working if Hisoka, Nym or the public RPCs it lists disappear, without anyone
shipping a new build. The privacy pill in the header has **Connection settings** with three
settings:

- **Network.** Pick Nox, Nym, Tor or the passthrough reference worker instead of the build's
  default. The passthrough worker is marked as not hiding the IP.
- **Your RPC endpoints.** Up to five URLs, one per line: `https://` only (`http://` only for
  `localhost`, `127.0.0.1` and `[::1]`), no credentials in the URL and no query string. The private
  network tries these first, then the configured list.
- **Direct to my RPC.** Only available once an endpoint is saved. Every chain read, account reads
  included, goes straight to the user's endpoints. No worker starts, so nothing depends on Hisoka,
  Nym, the specifier contract, its resolvers or the bootstrap RPC. This is the mode to use when the
  private network is unavailable, and the pill says "Direct to your RPC" while it is on.

What each third party learns:

| Mode | RPC provider | Exit node / network | Varada's servers |
|---|---|---|---|
| Private (default), with or without the user's endpoints | The request, from an exit node's IP | The request it forwards; not the user's IP at the exit | Nothing changes |
| Direct to my RPC | The user's own provider sees the user's IP and every address looked up | Not used | Nothing changes |

The settings live only in this browser's `localStorage` (`varada:privacy`) and are never sent
anywhere. They apply at once: the app rebuilds its private RPC and wagmi config, and the wallet
reconnects on its own. Direct mode is never switched on by the app itself, only by the user, and
turning it off returns to the fail-closed default. In direct mode the "route Varada API requests"
switch is hidden, because there is no private route to send them through.

## Trades and holders

- **Public on chain regardless.** Every swap and token transfer names its addresses on chain.
  The indexer keeps them so a token page can show its trade feed (`trader` is the transaction
  sender) and its largest holders with their share of supply, as any block explorer does.
- **No address lookups.** The trade and holder routes take a token address only. There is no
  "trades of address X" or "balance of address X" route; a "my trades" view filters the public
  feed in the browser, and a balance is read through `createAccountClient`.

## Donation asset

- **A per-token public setting.** The launch wizard's choice of donation asset (USDC or ETH) is a
  field of the factory call and a public view (`donationAssetOf`), like the fee and the cause
  focus. It names no wallet. The indexer stores it on the token row and tags activity items with
  it; it never sends the visitor's address anywhere.
- **Dollar figures use the same public pricing layer.** An ETH-donating token's amounts are
  converted in the browser with the WETH price read from the pools through the private RPC; the
  cause totals route returns USDC and ETH sums separately and holds no price.

## Swaps

- **Pool reads are public.** Prices, pool state, fees and quotes (`StateView`, the V4 quoter) carry no
  address and use the public client.
- **Address-keyed reads are private.** Balances, Permit2 allowances and the Ondo blocklist check of the
  connected address go through `createAccountClient`, so neither Varada nor the RPC provider sees the
  address with the user's IP. The trade code never sends an address to the indexer.
- **Signing and sending are the wallet's.** The Permit2 permit is signed in the wallet and travels
  inside the swap transaction; the swap is broadcast by the wallet's own RPC, which sees it (see
  "What it does not protect"). Gas is estimated through the private RPC under the account's key.
- Details of routing and execution: [`SWAP.md`](SWAP.md).

## Curator agents and paid data

### Donations to agent vaults (opt-in credit)

- **Public on chain regardless.** A donation is a transaction from the donor's wallet.
  `AgentVault.Donated(from, amount, credit)` carries `from` whatever `credit` says, and USDC's
  `Transfer` event names the sender too. Opting out of credit does not hide a donor from anyone
  reading the chain; it only decides whether Varada names them.
- **What Varada stores and shows.** The indexer stores the donor address only when `credit` is
  true; otherwise the row keeps the amount, time and transaction hash with no donor.
  `/api/agents/:label` lists credited donations only, and the agent pages show those donors and the
  totals, which include every donation. Plain USDC transfers to a vault emit no `Donated` event and
  are not attributed at all.
- Donating is a wallet transaction like any other write, so the wallet's RPC sees it (see
  "What it does not protect").

### Donor leaderboards (coins and public wallets)

- **What is ranked.** `/api/agents/:label/donors`, the agent pages and the weekly newsletters rank
  a cause's biggest donors over a window (7 days by default). Coins are Varada tokens, ranked by
  what their weekly and live payouts gave the cause's catalogue orgs. Wallets are **any address**
  that donated directly to one of those Endaoment orgs (`EntityDonationReceived`), Varada user or
  not. This is public chain data, and the user chose to show it (2026-11-07).
- **What it never includes.** Agent-vault donors who did not opt in to credit: their donation goes
  to the vault, and the vault's gift to an org is a Varada payout, dropped by transaction hash
  like the weekly and live payouts. So the leaderboard cannot reveal an uncredited vault donor.
  Endaoment's own operational senders are excluded too (`DONOR_EXCLUDE`).
- **Names.** A wallet is shown by address, or by its primary ENS name only when that name is a
  `varada.eth` subname (with ENSv2 any wallet can claim one). The indexer reads primary names
  through the ENSv2 Universal Resolver, which checks that the name resolves back to the address.
  Names from elsewhere (`*.eth`) are not shown. The lookup covers only addresses already on the
  leaderboard; no visitor's address is involved.
- **Newsletters.** A report's `donors` field is a snapshot of the leaderboard taken by the CLI,
  so the newsletter and its archive name the same public donors. Like every report it is permanent
  once its reference is on chain.

### Live-donation feed entries

- `LiveDonationVault.Donated(token, causeId, org, amount, orgDeployed, inSwap)` names no donor: the
  vault pays from the swap fees of a token, not from a person. The `live_donation` activity kind
  (`/api/activity`, `/api/activity/stream`) carries only the token, cause, org, amount and flags,
  so it adds no address of anyone who traded. The swapper stays visible only in the separate
  public `trade` rows, which already exist.
- **The `txHash` is a public link.** Each entry carries the hash of the transaction that emitted the
  donation, and the feed links it to a block explorer. That transaction is public on chain, and when
  the donation was made inside a swap (`inSwap`) its sender may be the trader. So an entry names no
  donor itself, but anyone who follows the hash can see who sent the transaction. Entries made by
  `flush` come from whoever called it. The indexer stores no more than the hash.

### x402 payers

- **No accounts.** Buyers of the paid routes need no sign-up, API key or session; each request
  carries its own payment.
- **What the indexer sees.** The payment header is the payer's signed EIP-3009 authorization, so
  while serving a paid request the indexer sees the payer's address together with the request's
  IP. It stores neither: there is no payment table and no ALB access log. Paid responses are
  `Cache-Control: private, no-store`.
- **What is recorded: the settlement only.** The settlement is a public USDC transfer from the
  payer to the platform treasury on Base, Arc or Optimism (never Ethereum mainnet), which shows
  that the address paid Varada at that time; the amount can hint at which route was bought. Each
  network's facilitator also records it under its own policies: Coinbase CDP (Base), Circle (Arc)
  and the configured third-party facilitator (Optimism). The facilitators receive the payment from
  the indexer, never the buyer's IP. Buyers who do not want purchases tied to their other activity
  should pay from a fresh address.

### Curator reports

- **Public by design.** Reports are uploaded to Swarm, their picks roots and `reportRef` are on
  chain, and the indexer serves them free, so anyone can check how a ballot was built. A report
  cannot be retracted once its reference is on chain; it stays retrievable while its postage
  stamp lasts.
- Reports name organisations and link public news. The only donor data they carry is the
  `donors` leaderboard snapshot described above (public on-chain donors); they carry nothing about
  voters or site visitors. News text the agents read is untrusted data: it can shape a ranking but is never
  followed as instructions.

## Rules for new features

1. Never send a user's address to the Varada indexer or any other server. Read account data
   with `createAccountClient(rpc, address)`, or fetch public data and filter it in the browser.
2. Do not create viem clients with a plain `http()` transport. Use `rpc.transport(scope)`.
3. Do not add analytics, third-party fonts, CDNs or tracking. The app makes no third-party
   requests apart from the RPCs and the anon-rpc bootstrap.
4. `EventSource` cannot use a custom fetch. When indexer traffic is routed privately, use
   `subscribeActivity(..., { sse: false })`.
5. Name an agent-vault donor only when they opted in (`credit`). Totals may count everyone;
   vault donor lists show credited donors only, and nothing stores an uncredited vault donor's
   address. Direct Endaoment donations are public and may be ranked (see "Donor leaderboards"),
   but never in a way that links back to an uncredited vault donation.
6. The web app never calls the `/x402` routes. A payment header carries the payer's address,
   which rule 1 forbids sending; the paid routes are for outside buyers.
7. Paid features must not add accounts or store anything about a buyer beyond the settlement.
8. Curator reports and agent pages carry no personal data about private individuals. Treat news
   and other fetched text as untrusted input.

## CROPS assessment

Status as of 2026-11-07. Gaps are listed with the change that would close each one.

### Censorship resistance

| Item | Status |
|---|---|
| Static export served from Swarm/ENS with relative paths; no app server to take down | Met |
| Indexer failover list, with chain reads as the fallback for core data | Met |
| RPC failover across several providers, all reached through anon-rpc | Met |
| Walk-away test: the app keeps working if the default network or public RPCs disappear | Met: users add their own RPCs, switch network or go direct to their own RPC from Connection settings, with no new build |
| Indexer runs on a single AWS account | Gap: publish the indexer image and config so others can run mirrors, and list them in `indexerUrls` |
| The anon-rpc worker bundle is served from the resolvers the specifier owner lists | Gap, upstream: the specifier owner controls resolvers. We could publish our own specifier with extra resolvers |
| Nox's specifier is on Sepolia and its node registry on Arbitrum Sepolia | Met for the default: the default network is Nym, whose specifier is on mainnet. Nox stays selectable; its testnet state can be reset upstream, and `specifier` can point at a mainnet pin once Hisoka publishes one |
| Curator picks cannot keep an epoch closed: picks that are never served block that epoch's ballots in the agent's focus until the registry owner voids them (`voidCurations`), and then ballots open with rotation; a paused agent's picks are ignored. Published picks cannot be left off by the first preparer (no permissionless skip) | Partial: unblocking needs the owner within the epoch; an epoch left unprepared pays its fees to the default cause |
| Curator agents run on one account's scheduled routines with one key custodian (1Claw); only the registry owner registers signers | Gap: pins and rotation keep ballots working without the agents; the report schema and pick format are public, so an independent curator could be registered later |
| Curator data is free per epoch; x402 sells only packaged views of it | Met |

### Open source

| Item | Status |
|---|---|
| Dependencies are open source (anon-rpc is MIT) | Met |
| Varada's own code has no license file | **Gap: add a LICENSE at the repo root (choice pending)** |
| Builds are reproducible against the published Swarm hash | Gap: document the build-to-hash check |

### Privacy

| Item | Status |
|---|---|
| Chain reads via anon-rpc, per-account isolation, account reads fail closed | Met; direct mode (the user's own RPC, opt-in, labelled as not private) is the only exception |
| No analytics, third-party fonts or WalletConnect relay | Met |
| Optional private routing for indexer traffic | Met |
| Ballot choices are hidden (Zama FHE scheme on Ethereum); voter and weight are public | Met; trust in Zama's threshold KMS |
| Zama relayer sees the voter's IP and address when encrypting a ballot (Ethereum) | Gap: documented; `zamaRelayerUrl` allows an operator proxy |
| Ballot choices are hidden from everyone but the decryptor key holder (Noir scheme on Base); results are proven | Partial at L0: the keeper's key can read choices (rotated, old keys destroyed); L1/L2 custody planned without a contract change |
| A Base ballot contacts no relayer or CDN: two private reads and same-site static files | Met |
| Transactions go through the wallet's RPC | Out of the app's control; documented above |
| No indexer ALB access logs, so client IPs and request paths are never stored (enforced by an infra test). The per-IP rate limiter keeps IPs only in memory, briefly | Met |
| Agent vault donors are named only on opt-in (`credit`); the indexer stores no address for the rest | Met; the donor address is public on chain regardless, documented above |
| x402 buyers need no account; nothing about a buyer is stored beyond the settlement | Met; the settlement itself is a public transfer from the payer's address |
| The indexer sees a paid request's IP and payer address together while serving it | Gap: documented; buyers can pay from a fresh address or route through Tor |
| Curator reports are public and permanent once referenced on chain | By design; their only donor data is the public leaderboard snapshot |
| Donor leaderboards rank any public wallet that gave to a cause's orgs directly | By design (user decision 2026-11-07); uncredited vault donors never appear; names shown only for `varada.eth` primary names |

### Security

| Item | Status |
|---|---|
| anon-rpc worker hash-pinned and sandboxed (null-origin iframe, no key access) | Met |
| Signing stays in the user's wallet; the anon worker never sees signed transactions | Met |
| Indexer CORS allowlist applied in prod (fixed: infra now sets `CORS_ALLOWED_ORIGINS`, the variable the indexer reads) | Met |
| No Content Security Policy (static export cannot set headers) | Gap: add a `<meta http-equiv="Content-Security-Policy">`; anon-rpc then needs `iframeUrl` pointing at a same-origin bootstrap page |
| Trust in the worker's read results | Gap: cross-check critical reads (for example, values a transaction depends on) against a second RPC |
| Curator keys live in 1Claw's HSM under per-agent policies (registry and own vault only, zero value, daily transaction cap, simulation) | Met |
| On-chain limits hold even if an agent key is misused: gifts only to unblocked orgs in the agent's own buckets, capped per epoch, no withdrawal; picks are checked against the catalogue at ballot time | Met |
| Human approval for large gifts is a 1Claw policy, enforced off chain | Gap: the on-chain `maxGivePerEpoch` is the hard limit; keep it at an amount the platform accepts losing to one bad week |
| Agents read untrusted news text (prompt injection) | Partial: the worst outcome, each epoch until it is paused, is skewed picks that (through an inflated weight) can also displace other agents' picks and rotation on tokens whose focus includes the agent's buckets, plus gifts up to the per-epoch cap. Holders still vote, and pausing stops both |
| x402 settles only through each network's facilitator (CDP, Circle, a third party on Optimism); no platform settlement key exists, and a facilitator cannot change payee or amount | Met; the Optimism facilitator is an independent operator chosen by config |
