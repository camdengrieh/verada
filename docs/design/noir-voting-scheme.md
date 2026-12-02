# Noir voting scheme (Base; Ethereum keeps ZamaVotingScheme)

Status: implemented and deployed on Base (8453) as `NoirVotingScheme`. Not independently audited. Ethereum keeps the Zama scheme.
Every number below was measured on this branch (Apple M3 Max, 16 cores; nargo 1.0.0-beta.20,
bb 5.0.0-nightly.20260324, bb.js 5.0.0-nightly.20260324, forge 1.7.1). Each measurement comes with
the command that reproduces it (see "Reproducing").

Target chain. The product runs on **Base (8453)** next to Ethereum. The scheme has no chain-specific code:
the poll id includes `block.chainid`, it uses only standard precompiles, and it needs no relayer,
coprocessor or API key. It was rehearsed on both a Base mainnet fork (fresh governors) and an
Ethereum mainnet fork (the live governors, swapped with `setScheme`). The costs are given for both
chains, and the choice between designs is re-evaluated for Base in section 4.4.

## 1. Recommendation

**Design C: ballots encrypted to a decryptor key, with no ballot proof, and a batched Noir tally
proof.**

- **The ballot.** The voter's browser computes an ECDH on Grumpkin against the poll's decryptor
  public key, and adds a Poseidon2 keystream, bound to the poll and the voter, to the option index.
  The ballot is 96 bytes, `abi.encode(ex, ey, c)`. The browser creates no proof: it runs a
  4,328-gate Noir program in noir_js, which takes under 1 ms after the WASM loads.
- **The chain.** The scheme checks that the point is on the curve and that every value is a
  canonical field element. It then appends `(msg.sender, governor weight, ex, ey, c)` to a
  Poseidon2 hash chain per poll, with a checkpoint every 32 ballots.
- **The tally.** The key holder proves in one UltraHonk (ZK) proof per 32 ballots that it
  decrypted exactly the chain's ballots with the secret key of the poll's public key and summed
  each valid choice's weight. The proof reveals all counts for a tally poll (`IVotingScheme`), or
  only the winner for an outcome poll (`IOutcomeVotingScheme`): argmax, ties to the lowest index,
  `minWeight`, the hidden `minBallots` quorum over counted weight, and `NO_WINNER`. Anyone can
  submit the proof.
- **Migration.** `NoirVotingScheme` implements `IOutcomeVotingScheme` unchanged. It plugs into
  the live EpochGovernor, RotationGovernor and TakeoverGovernor through `setScheme`, with no
  redeploy. A mainnet-fork test does exactly that and finalizes an epoch, a rotation round and a
  takeover with real proofs. On Base, the same governors deployed fresh work with it, rehearsed on
  a Base fork.
- **Trust.** At launch there is one decryptor, the keeper (level L0 below). The contract does not
  care how the key is held, so the same verifier and contract support moving to a t-of-n key
  later (L1 custody, or L2 MPC proving with co-noir) without a contract change. **This is the
  owner's decision** (section 7).

Why C over the alternatives:

- **No browser proving.** That removes the SharedArrayBuffer/COOP-COEP requirement, which a static
  Swarm/eth.limo site cannot set; the 3 MB bb.js download; and SRS hosting. Ballots are instant on
  phones.
- **Cheaper ballots.** A ballot costs about 137k gas through the live EpochGovernor. Every
  proof-per-ballot design costs at least 2.28M gas just to verify the ballot proof.
- **Every ballot is processable.** A malformed or copied ballot can neither block the tally nor
  count. Every accepted ballot is processed: either it counts as a valid choice, or it counts as
  nothing.
- **Hidden quorum.** The outcome rules (including the hidden quorum) are plain Noir code, not FHE
  circuits with HCU depth limits. That lifts the scheme's 10-option cap for outcome polls to 32.
  RotationGovernor's own `MAX_OPTIONS = 10` constant remains, and lifting it needs a redeploy,
  which Base gives anyway.

## 2. Requirements and constraints (as checked)

| Requirement | How it is met |
|---|---|
| Choice hidden until close | Only the decryptor key holder can decrypt. No ballot data reveals the choice; the ciphertext is IND-CPA under ECDH plus a Poseidon2 PRF. |
| Only totals, or only the winner, revealed | Tally polls publish `uint64[] counts`. Outcome polls publish one `uint8` (`tallyOf` stays not final). |
| Tally verifiable on chain | One UltraHonk ZK proof per batch, verified by the bb-generated Solidity verifier against public inputs the contract builds from its own state. |
| Ballots created in the browser, static site, no backend secret | noir_js executes `circuits/voting/ballot` (0.97 MB of gzipped WASM plus a 12 KB circuit). No relayer, key server or API key. |
| No API keys or third-party networks | None. The keeper proves with the native bb binary. |
| Many concurrent polls, cheap to open | `open` writes one storage slot: 45k gas through a governor. Polls without ballots are final at close with no proof. |
| Voter address and weight public | Both are in the hash chain and the `BallotCast` event, as with Zama. |
| MAX_OPTIONS 32, one ballot per voter bound to `msg.sender`, 40-bit weights, min counted weight, minVoters | All kept with Zama's semantics: `MAX_WEIGHT = 2^40 - 1`, `minCountedWeightOf`, plaintext early exit, and the hidden quorum only where Zama checks it. |

Live parameters that matter (Ethereum mainnet, read on 2026-11-09): EpochGovernor
`epochLength = 2700 s`, `tallyGrace = 1800 s`, `defaultCause` set (`0x8f95…be72`);
RotationGovernor `minVoters = 2`, `MAX_OPTIONS = 10`; deploy config
`ROTATION_MIN_COUNTED_WEIGHT = 10,000,000`. A tally therefore has 30 minutes after an epoch ends.
Proving takes about 0.4 s.

## 3. The chosen design in detail

### 3.1 Cryptography

- **Curve.** Grumpkin, `y^2 = x^3 - 17` over the BN254 scalar field `r`. It is native in Noir:
  `fixed_base_scalar_mul` and `multi_scalar_mul` are black boxes.
- **Decryptor key.** `sk` is a Grumpkin scalar and `PK = sk*G`. The owner registers `PK` with
  `addKey(x, y, custody)` and points `setDefaultKey` / `setGovernorKey` at it. A poll pins its key
  id at `open`.
- **Poll id.** `pollId = keccak256(abi.encode(chainid, scheme, governor, token, scope)) mod r`. It
  seeds the hash chain and binds the keystream.
- **Ballot.** The voter takes a fresh random scalar `e` and computes `E = e*G` and `S = e*PK`. The
  keystream is `k = sponge(1, [S.x, S.y, pollId, voter])` and the ciphertext is `c = choice + k`.
  The sponge is Poseidon2 (t=4, rate 3), with `domain*2^64 + len` in the capacity element.
- **Decryption.** In the circuit, `S = sk*E` and `m = c - k(S, pollId, voter)`. The choice is
  valid iff `m ∈ {0..optionCount-1}`, tested as 32 equalities, so no range check is needed on an
  arbitrary field element.
- **Binding.** The voter address in the keystream comes from the chain record, which is
  `msg.sender`. A ballot copied by another sender, or replayed into another poll, decrypts to a
  random field element and counts as nothing (`test_copied_ballot_is_garbage`; fixture poll A
  copies a 1000-weight ballot and the counts are unchanged). Without the binding, a copier could
  learn a whale's choice from which count grew by the copier's own distinctive weight.
- **Hash chain.** One step is `h = P(prev, voter*2^64 + weight, ex, CAP_1)[0]`, then
  `next = P(h, ey, c, CAP_2)[0]`. `P` is Barretenberg's Poseidon2 permutation, and on chain only
  lane 0 is needed (`NoirBallotChain`, the vendored zemse Yul code, MIT). The packing is injective
  because `weight` is a u64 in the circuit and the contract only records addresses. The
  compatibility vector is in `test_chainStepMatchesNoir`, and every fixture proof re-checks it.
- **Batch state.** `state = sponge(3, [counts[32], valid, salt])`, where
  `salt = sponge(5, [sk_lo, sk_hi, pollId])`. Any holder of the key can continue a partly
  tallied poll, and nobody can choose a salt.

### 3.2 Circuits (`circuits/voting/`)

| Package | Role | Size (UltraHonk gates) |
|---|---|---|
| `lib` (`varada_voting`) | sponge, keystream, `chain_step`, encrypt/decrypt, `one_hot`, `winner_of` | — |
| `ballot` | Browser ballot builder; it only executes. A proof is optional (well-formedness), and it was measured. | 4,328 |
| `tally` | Batch tally, `B = 32` | 53,998 (2^16) |
| `ballot_elgamal` | Design A ballot with validity proof (measured alternative) | 33,122 (2^16) |
| `bench/*` | Per-primitive costs | — |

Tally circuit public inputs (47 values): `poll_id, pk_x, pk_y, option_count, outcome, min_counted,
min_weight, min_ballots, chain_in, count, state_in, finalize`, then the return values `chain_out,
state_out, counts_out[32], winner`. The results are return values, so the keeper never has to know
them in advance: it executes, reads them, and proves. Outcome rule (`winner_of`): a strict running
argmax from a zero best over `i < option_count`, then `NO_WINNER` unless `best >= min_weight` and
`valid >= min_ballots`. `valid` counts in-range ballots with `weight >= min_counted`. The contract
passes `min_ballots = 0` wherever Zama skips its encrypted quorum check (counting off, or
`minBallots <= 1`), so the semantics match `ZamaVotingScheme` exactly.

Tests: 17 nargo tests. They cover round trips, copy and replay garbage, ranges, the winner rules
(ties, `minWeight`, quorum, options outside the count), single and two-batch tallies, a wrong key,
a forged state, and limiting `count` to what is hashed.

### 3.3 Contract (`contracts/src/governance/NoirVotingScheme.sol`, 10.0 KB via-IR)

Mapping onto the interfaces:

| Interface function | NoirVotingScheme |
|---|---|
| `open(token, scope, n)` | Governor only. One slot: `optionCount`, the pinned `keyId`, and `minCounted` copied from `minCountedWeightOf[governor]`. |
| `castBallot(gov, token, scope, ballot)` | `ballot` = exactly 96 bytes. Checks `c < r`, a canonical on-curve `(ex, ey)`, governor `authorizeBallot` (which returns the weight), open, not closed, `0 < weight <= 2^40-1`, one per voter. Appends to the chain, stores a checkpoint every 32 ballots, emits `BallotCast` and `BallotCiphertext(…, index, ex, ey, c)`. |
| `requestTally` | Closes. With no ballots it is final at once with zero counts. |
| `requestOutcome(…, minWeight[, minBallots])` | Closes for the outcome only. It ends at once with `NO_WINNER` on the plaintext minimum, the same as Zama. Otherwise it stores `minWeight` and the effective hidden `minBallots`. |
| `submitTally(gov, token, scope, cleartexts, proof)` | `cleartexts = abi.encode(uint64[] counts)` with one count per option. `proof` is the final batch, `ballotCount - processed` ballots ending at the chain head. Permissionless. |
| `submitOutcome(…, cleartexts, proof)` | `cleartexts` = one 32-byte word, the winner or `NO_WINNER`. Permissionless. |
| `submitBatch(gov, token, scope, stateOut, proof)` (new) | An intermediate full batch must end at its checkpoint, so a bogus batch cannot strand a tally. |
| `tallyOf`, `outcomeOf`, `hasVoted`, `ballotCount`, `isOpen`, `isClosed`, `optionCountOf`, `isGovernor`, `MAX_OPTIONS` | Same semantics as Zama. |
| `pollId`, `tallyCursor` (new views) | What the browser and the keeper need. |

Owner functions: `setGovernor`, `setMinCountedWeight`, `addKey`, `setDefaultKey`,
`setGovernorKey`. Ownership uses Ownable2Step. The verifier and `NoirBallotChain` are immutable
constructor arguments. A new circuit means a new scheme, which governors adopt with `setScheme`
for new polls.

Linking: the bb ZK verifier calls an **external library**, `ZKTranscriptLib` (6,108 runtime
bytes), which must be deployed and linked into `TallyVerifier` at deploy time. `NoirBaseE2EFork`
links it by hand from the `noir` profile artifacts; a deploy script must do the same.

Size: the ZK verifier is 25,175 runtime bytes at 200 optimizer runs, which is over EIP-170
(Base enforces it too). At 1 run it is 24,246 bytes and verification costs 16k more gas, so the
`noir` profile builds verifiers at 1 run. Inlining Poseidon2 into the scheme made it 51.5 KB under
via-IR, so the permutation lives in `NoirBallotChain` (21.2 KB) and costs one extra call per ballot.

## 4. Measurements

### 4.1 In-circuit cost of the building blocks (`circuits/voting/scripts/bench-gates.sh`)

| Primitive (per call) | Gates |
|---|---|
| Poseidon2 chain step (2 permutations) | **175** |
| keccak256 chain step, 192 B (2 keccak-f + byte decomposition) | 37,673 |
| sha256 chain step, 192 B (4 compressions) | 17,528 |
| Grumpkin variable-base scalar mul (254-bit) | ~773 |
| Grumpkin fixed-base scalar mul | 574 |

The Poseidon2 chain is 215 times cheaper in circuit than a keccak chain. It is also the only one of
the three that co-noir can run under MPC (keccak is unimplemented there). On chain it costs about
2 × 20k gas per ballot.

| Tally batch size B | 1 | 8 | 32 | 64 | 128 | 256 |
|---|---|---|---|---|---|---|
| Gates | 10,156 | 20,056 | **53,998** | 99,254 | 189,766 | 370,790 |

That is about 1,414 gates per ballot (one ECDH, two chain permutations, two keystream permutations
and the one-hot sum) plus about 8.7k fixed.

### 4.2 Proving time (`circuits/voting/js/bench-bbjs.mjs`)

| Circuit | Execute (noir_js) | Native bb prove (`-t evm`, 16 threads) | bb.js WASM, 1 thread | bb.js WASM, 8 threads | Proof |
|---|---|---|---|---|---|
| `ballot` (design C; the browser only executes) | 0.8–2.5 ms | 122 ms | 242–292 ms | 85–136 ms | 7,616 B |
| `ballot_elgamal` (design A ballot) | 16 ms | 347 ms | 1,486–1,528 ms | 325–379 ms | 8,768 B |
| `tally` B=32 | 68–130 ms | **412–430 ms** | 1,862–1,910 ms | 417–454 ms | 8,768 B |
| `tally` B=128 | 321 ms | 1,226 ms | 6,152–6,207 ms | 1,298–1,360 ms | 9,536 B |

The native times include process start and writing the VK. A static gateway gets no
SharedArrayBuffer, so browsers would run bb.js single-threaded. A mid-range phone is commonly
3–5 times slower than an M3 core, which puts a design A ballot at roughly 4.5–7.5 s (an estimate
from the 1-thread figure, not a phone measurement). A design C ballot never proves.

### 4.3 Gas (forge, `FOUNDRY_PROFILE=noir`; execution gas, excluding the 21k intrinsic and calldata)

| Operation | Gas |
|---|---|
| `TallyVerifier.verify` (ZK, 2^16, 47 PI) | **2,522,076** (1 run; 2,505,997 at 200 runs) |
| `verify`, tally B=128 (2^18) | 2,645,646 |
| `verify`, `ballot` proof (2^13, 8 PI) | 2,278,782 |
| `verify`, `ballot_elgamal` (2^16, 71 PI) | 2,557,983 |
| `verify`, tally **without ZK**, `--optimized` (reference only) | 592,202 |
| Proof calldata (8,768 B) | ~136,700 |
| `open` (through a governor) | 45,315 |
| `castBallot`, mock governor (first / later ballot of a poll) | 115,271 / 88,486 |
| `castBallot`, **live EpochGovernor**, mainnet fork (first / later) | **183,777 / 137,092** |
| `castBallot`, live RotationGovernor (first / later) | 151,111 / 126,326 |
| `submitTally` (≤ 32 ballots) | 2,591,544 (live fork: 2,594,931) |
| `submitOutcome` | 2,543,198 (live fork: 2,546,345) |
| `submitBatch` (32 ballots) | 2,584,830 |
| Deploy: TallyVerifier / NoirBallotChain / NoirVotingScheme | 4.90M / 2.37M / 2.42M (plus `ZKTranscriptLib`, 6.1 KB, est. ~1.3M) |
| **Base fork, fresh governors (via-IR build), 32-option EpochGovernor ballot**: `castBallot` first / later | 227,768 / 181,127 |
| Base fork: `submitTally` (32 options) / `submitOutcome` | 2,681,586 / 2,544,978 |

Verification cost grows by about 60k gas per doubling of circuit size and depends little on the
number of public inputs. The ZK flavour is mandatory: the tally witness holds the decryptor key
and every choice. This bb version has no optimized ZK verifier ("not currently available"); if
one ships, the gas drops toward the 0.59M of the non-ZK variant.

Zama, for comparison (repo figures, not re-measured): about 971k gas of FHE work per 32-option
ballot, plus the governor; live `requestTally` about 372k; `submitTally` about 682k. Rotation
polls are capped at 10 options by the coprocessor's HCU depth limit.

### 4.4 Costs per chain, and the choice between designs on Base

Measured fees on 2026-11-09:

- **Base**: block 55.1M, L2 gas price 0.006 gwei (base fee 0.005). The L1 data fee from the
  `GasPriceOracle` was 1.13e11 wei for a `submitTally`-sized calldata (9.4 KB, mostly an
  incompressible proof) and 1.6e9 wei for a `castBallot`.
- **Ethereum**: the deploy-day gas price of about 0.3 gwei, as an assumption.

| Per… | Base (0.006 gwei + L1 fee) | Ethereum (0.3 gwei) |
|---|---|---|
| Design C ballot (~160k including intrinsic and calldata) | ~9.6e11 wei ≈ 0.000001 ETH | ~4.8e13 wei ≈ 0.00005 ETH |
| Design C tally per poll per 32 ballots (~2.75M) | ~1.66e13 wei ≈ 0.000017 ETH | ~8.3e14 wei ≈ 0.0008 ETH |
| Design A ballot (≥ 2.56M verify + 137k calldata + ~100k state) | ≈ 0.000017 ETH | ≈ 0.0009 ETH |

`NoirBaseE2EFork` measured the same on the Base fork, using the fork's base fee plus a 0.001 gwei
tip, and the L1 oracle on the real calldata:

| Transaction | Total fee |
|---|---|
| `castBallot` | 1.2–1.5e12 wei (≈ 0.0000012–0.0000015 ETH); the L1 share is 2.5e9 |
| `submitTally`, 32 options | 1.63e13 wei (≈ 0.000016 ETH); the L1 share is 1.15e11 |
| `submitOutcome` | 1.55e13 wei |

What changes on Base:

- **Gas stops deciding.** The on-chain Poseidon2 chain (+40k gas), per-ballot storage and even a
  Honk verification per ballot cost fractions of a cent. On Ethereum, design A's per-ballot
  verification made it about 18 times more expensive per ballot; on Base it is affordable.
- **What still decides is the browser and the trust model.** Design A needs bb.js and a
  single-threaded proof on phones (seconds), and it requires a validity proof per ballot,
  because a homomorphic aggregate cannot be repaired after one bad ciphertext. In return, threshold
  decryption of an aggregate hides individual ballots from fewer than t key holders without MPC
  proving. Design C needs neither and reaches the stronger model (nobody learns choices or counts)
  only with co-noir MPC.
- **Batch size.** Larger batches are cheap on Base (+60k gas per doubling), so `B = 128` or
  `B = 256` would let one proof cover almost every poll (1.2 s and about 2.5 s native). The cost is
  proving time for small polls, which pad to B.
- **Recommendation for Base:** keep design C, possibly with `B = 128`. Choose design A only if the
  owner wants committee privacy of individual ballots at launch and accepts in-browser proving.
  Section 7 has the decision list.

## 5. Alternatives considered (with measurements)

| | A: exp. ElGamal on Grumpkin (homomorphic) | B: ElGamal on BN254 G1 | **C: ECDH + Poseidon2 to the decryptor (chosen)** | globalpvp (NaCl box + reveal-all) |
|---|---|---|---|---|
| Ballot proof | Required: one-hot, weight, 33 ciphertext points; 33,122 gates | Required; non-native curve in circuit | None (optional 4,328-gate proof) | Eligibility only (anonymous membership) |
| Browser cost | bb.js, 1.5 s/1 thread (M3), ~3 MB WASM + SRS | Infeasible in browser (see below) | noir_js execute < 1 ms (0.97 MB WASM) | bb.js proof plus a NaCl box |
| Per-ballot gas | ≥ 2.56M verify + calldata (+ on-chain aggregation of 33 points, or a hash chain) | Aggregation via precompiles (~33 × 2 ecAdd) but the same proof cost | **137k** (live governor) | Proof verify (~2M+) + storage |
| Tally | Partial decryption of the aggregate (+ DLog ≤ 2^40); circuit or DLEQ | Same | 1 proof per 32 ballots, 2.52M | Keeper reveals every vote in plaintext |
| Who learns individual choices | Nobody below the threshold t (counts go to the combiner) | Same | The key holder (L0/L1); nobody under L2 MPC | Everyone, after the reveal |
| Every ballot processable | Needs the validity proof (a bad ciphertext would poison the aggregate) | Same | Yes (curve and field checks on chain; any plaintext counts or is ignored) | No (see 5.1) |

Design B was not measured. `noir_bigcurve` v0.9.0 does not compile with nargo 1.0.0-beta.20 (91
errors), and its main branch targets Noir 1.0.0. BN254 G1 arithmetic is non-native in a BN254
circuit: every field operation becomes multi-limb bignum arithmetic. The existing
`ballot_elgamal` needs 33 native scalar multiplications (about 26k of its 33k gates), so even a
conservative 100 times blow-up per non-native multiplication puts design B at millions of gates
per ballot, well beyond browser proving. It buys nothing that design A does not: Grumpkin points
can be aggregated in-circuit at about 10 gates per addition.

Hash-chain variants for design C: keccak costs +37.5k gates per ballot in the tally (and blocks
co-noir); sha256 costs +17.4k gates per ballot. Either saves about 40k gas per ballot, which
matters on Ethereum but not on Base. Poseidon2 was kept.

The Interfold / CRISP scheme was rejected before this work: no mainnet CRISP, a 10-option cap,
hours of DKG per poll, and a server that sees the inputs.

### 5.1 The globalpvp approach (studied read-only at `../globalpvp`)

What it does (`packages/circuits/vote_eligibility`, `GovernanceVotingV2.sol`,
`app/lib/noir/{proverWorker,encrypt}.js`, keeper `src/index.js`):

1. A Noir circuit proves the voter is the top holder of some country, using a Poseidon Merkle
   proof against a keeper-published root. It outputs a per-round nullifier and a rank weight,
   which keeps the voter anonymous. The browser proves it with bb.js in a Web Worker
   (`noir_js` + `@aztec/bb.js` 5.0.0-nightly.20260324, the same versions we use).
2. The choice is NaCl-boxed to the keeper's X25519 key. A keccak commitment
   `(voterCountry, target, salt)` is stored next to the ciphertext.
3. After the window, the keeper decrypts and calls `revealAndFinalize` with every plaintext. The
   contract checks each commitment and tallies in Solidity.

Compared with Varada's needs and with design C:

- **Different goal.** It hides who voted; the choice becomes public at the reveal. Varada needs
  the opposite: voter and weight are public, and the choice is hidden forever (only totals or the
  winner are published). Reveal-all fails Varada's core requirement.
- **Non-ZK proofs.** The worker calls `generateProof(witness, { keccak: true })`, which in bb.js
  5 sets `disableZk: true`, and the fork test notes "bb prove --verifier_target evm-no-zk". Non-ZK
  Honk proofs are not zero-knowledge, so the "anonymous" eligibility witness (voter address,
  country, rank) is not formally hidden. **Lesson adopted:** design C always proves with
  `-t evm` (ZK).
- **Liveness and DoS.** Any voter can store an `encryptedVote` that does not open its
  commitment. `revealAndFinalize` requires `reveals.length == voteCount` and reverts on a
  mismatch, so one malicious ballot blocks finalization. Design C processes every recorded ballot
  by construction.
- **Correctness.** `revealAndFinalize` does not check that `voteIndex` values are distinct, so the
  keeper can reveal one vote twice and skip another. Design C's proof covers exactly the chain's
  ballots, in order.
- **Copying and front-running.** The proof's public inputs do not include the commitment or
  ciphertext. A mempool observer can resubmit the proof with its own payload and burn the
  nullifier. Design C binds each ballot to `msg.sender` (the chain record and the keystream).
- **Trust.** It has a single keeper key held in an env var (`KEEPER_NACL_SECRET_KEY`), which sees
  everything. That is the same as our L0, but globalpvp then publishes everything.
- **Patterns reused:**
  - A dynamic-import Web Worker for any WASM work, kept off the main bundle.
  - The compiled circuit JSON served as a static asset.
  - A separate foundry profile for the bb verifier (no via-IR, solc ≥ 0.8.27).
  - The EIP-170 problem with the Honk verifier, which globalpvp left open; here it is solved with
    optimizer runs = 1.
  - Exactly matching nargo and bb.js versions.
- **Not reused:**
  - The COOP/COEP headers that globalpvp's Next server sets for multithreaded bb.js. The Varada
    site is static on Swarm/eth.limo and cannot set them, which is one more reason design C keeps
    proving out of the browser.
  - NaCl, because it is not provable in Noir.

## 6. Threat model

Actors: voters, a copier or front-runner, the key holder or holders, the keeper (often the same
party as the key holder), the scheme owner, and RPC/indexer operators.

| Actor / compromise | Privacy | Correctness | Liveness |
|---|---|---|---|
| Voter submits garbage (wrong key, out-of-range, random) | — | Counts as nothing (as with Zama) | Cannot block: curve and field checks on chain, and any plaintext is handled in circuit |
| Copier resubmits another voter's ciphertext | Learns nothing: it decrypts to garbage under the copier's address | Counts as nothing | — |
| Voter wants to prove their vote (vote selling) | Possible: a voter can reveal `e` (no receipt-freeness, which Zama also lacks in practice). MACI-style key changes would add it; out of scope. | — | — |
| **Key holder, honest but curious** | Learns every choice in every poll under its key, and every count (including outcome polls). | Cannot forge: the proof binds `sk ↔ PK`, every chain ballot, the weights and the rules. | — |
| **Key holder malicious / key stolen** | As above, plus it can leak choices: privacy is lost for every past poll under that key, unless keys are rotated and old keys destroyed (forward secrecy). | Still cannot forge results or skip, reorder or alter ballots; at worst it withholds. | Can withhold the tally: the governors' fallbacks apply (section 8). A bogus intermediate batch is impossible (checkpoints). |
| Keeper without the key | — | Cannot submit anything that verifies | Anyone holding a valid proof can submit it |
| Scheme owner | Can register a key it controls and point future polls at it (`addKey`/`setDefaultKey`), the same power as `setScheme` on the governors today. Already-opened polls keep their pinned key. | Cannot change pinned polls. A new verifier means a new scheme. | — |
| Non-ZK proof (misconfiguration) | Would leak information about `sk` and the choices | — | — |

Decryptor trust levels (the contract is identical for all three; only key custody and the proving
setup change):

- **L0 — single key (keeper).** Zama's KMS was a 13-party threshold; L0 is weaker for privacy but
  stronger for correctness (Zama's results were signed, ours are proven).
  - The keeper holds `sk` (for example in AWS Secrets Manager or KMS, decrypted only in the
    proving process).
  - Rotate keys per period, say weekly, with `addKey` + `setDefaultKey` (new polls pin the new
    key), then destroy the old `sk` once its polls are tallied. That bounds a later compromise to
    the open polls.
- **L1 — t-of-n custody, single prover.**
  - A dealer, or a simple Pedersen/Feldman DKG among n operators, Shamir-shares `sk`; any t can
    reconstruct it to tally.
  - Gains: liveness (any t operators) and at-rest safety (one stolen share reveals nothing).
  - Privacy at tally time is still that of one prover. It is cheap to run.
- **L2 — t-of-n MPC proving (TACEO co-noir, MIT/Apache, self-hosted, no service).** No operator
  ever sees `sk`, a choice or a count: an outcome poll reveals only the winner, which matches
  Zama's guarantees. Facts from TACEO's repository:
  - Supported: Poseidon2, MultiScalarMul and range in MPC; REP3 (3 parties) and Shamir proving;
    the UltraKeccak(ZK) flavour that bb's Solidity verifier uses.
  - Keccak is unimplemented, which is one more reason for the Poseidon2 chain.
  - Commit `7d992613` targets exactly nargo 1.0.0-beta.20 and bb 5.0.0-nightly.20260324.
  - Not measured here: MPC proving time, end-to-end verifier compatibility, and the DKG producing
    REP3 shares of `sk`. This is work package WP7.

## 7. Decisions needed from the owner

1. **Decryptor trust model at launch.** Recommended: L0 (keeper key with weekly rotation and
   destruction of old keys), plus L1 Shamir backup shares (2-of-3) for recovery. Adopting L2 via
   co-noir would follow later and needs no contract change. Alternatively, choose design A with
   threshold ElGamal (individual ballots hidden from fewer than t holders; counts known to the
   combiner; browser proving of about 1.5 s on an M3 core, single-threaded) if committee privacy
   must exist on day one.
2. **Who holds the key and where.** For example, the publisher keeper's AWS account (Secrets
   Manager or KMS), or a separate operator. Also the rotation cadence.
3. **Base batch size.** `B = 32` (0.4 s, 2.52M gas) or `B = 128` (1.2 s, 2.65M gas). On Base the
   gas is negligible either way.
4. **Accept that the key holder learns counts of outcome polls** under L0/L1. Zama hid them from
   everyone. Only L2 restores that.
5. **Third-party launchpad tokens on Base.**
   - A typical third-party launchpad token is OZ `ERC20Votes`. It does not override
     `clock()`, so its clock is the OpenZeppelin default, block number. It does not
     auto-delegate, so holders have no votes until they call `delegate`.
   - The scheme is unaffected, because weight is a governor-supplied public value.
   - The governors are not unaffected: `HoldWeightLib` and the hold windows read timestamp
     checkpoints (`VaradaToken` is timestamp-clocked and self-delegates). Base governors over
     such tokens need block-number snapshots and a delegation UX, or an adapter. That is a
     governor change to plan with the Base redeploy.

## 8. Liveness: what if the decryptor never posts

The scheme has no timeout of its own; each governor's existing fallback applies:

- **EpochGovernor.** `finalizeEpoch` reverts `TallyNotFinal` until
  `epochStart(epoch + 1) + tallyGrace` (live: 1800 s), then falls back to `defaultCause` (live: set
  and active) and emits `TallyTimeoutFallbackApplied`. Funds are never stranded.
- **RotationGovernor.** The round stays `Closed` and the token keeps its current cause. Later
  rounds are prepared independently (`prepareRound` builds a new round per target). A late proof
  still applies from the next boundary (`test_fork_rotationWithALateTally` semantics).
- **TakeoverGovernor and period proposals.** Without a tally, they expire after the execution
  window.

Mitigations: L1 or L2 custody (any t can tally); the keeper's existing retry with backoff;
permissionless submission (a proof can be relayed by anyone); and checkpoints, so partial progress
is never lost.

## 9. Interfaces and flows

### 9.1 Ballot byte format

`ballot = abi.encode(uint256 ex, uint256 ey, uint256 c)`, exactly 96 bytes, with each value below
`r` and `(ex, ey)` on Grumpkin. Event `BallotCiphertext(address indexed governor,
address indexed token, uint256 indexed scope, uint256 index, uint256 ex, uint256 ey, uint256 c)`
follows `BallotCast` in the same transaction.

### 9.2 Web flow (`apps/web`)

1. `useCastBallot` keeps its phases. "encrypting" now executes the ballot program.
2. Add `noirVoteAdapter` beside `zamaVoteAdapter` in `lib/vote-adapter.ts`, using the same
   `VoteAdapter.buildCall` seam. It reads `scheme.keys(scheme.keyIdOf(governor) || defaultKeyId)`,
   or better the poll's pinned key through `tallyCursor(...).keyId`, and `scheme.pollId(gov,
   token, scope)` through the private RPC.
3. It draws `e` with `crypto.getRandomValues` (48 bytes reduced mod the Grumpkin order) and runs
   `new Noir(ballotJson).execute({...})`, which returns `(ex, ey, c)`. It encodes them with viem.
   No network access is needed beyond the two reads. Nothing is persisted.
4. Lazy-load `@noir-lang/noir_js` (acvm 0.73 MB + abi 0.24 MB gzipped WASM) and `ballot.json`
   (12 KB gzipped) with a dynamic import in a Worker, as globalpvp does. Ship the WASM as a static
   asset in the Swarm site. No COOP/COEP is needed.
5. An alternative with zero WASM is a TS Grumpkin implementation (BigInt, as in
   `circuits/voting/js/voting.mjs`) plus a TS Poseidon2 using the vendored constants. It is
   smaller, but it is a second implementation that must be cross-tested against the circuit.

### 9.3 Keeper flow (`services/publisher`)

Replace the `PublicDecryptor` seam (`keeper/decrypt.ts`) with a `NoirTallyProver`:

1. For each closed poll (`isClosed && !final`), read `tallyCursor` (key id, ballot count,
   processed, `chainIn`, `stateIn`, head).
2. Fetch `BallotCast` + `BallotCiphertext` logs for the poll from the indexer (preferred; logs are
   already indexed) or the RPC. Rebuild the ballots in index order and check the chain head
   locally before proving.
3. While more than `BATCH_SIZE` ballots remain, prove a full batch (`finalize = false`), call
   `submitBatch(stateOut)` and carry the running counts.
4. Prove the final batch, then call `submitTally(abi.encode(counts))` or
   `submitOutcome(abi.encode(winner))`.
5. Proving: execute with noir_js, then run the native `bb prove -t evm` (as `ffi.mjs` does), or
   use bb.js in Node. Keep `sk` in memory only, loaded from the secret store at start.

Today's keeper steps (open, close, finalize, settle, distribute) are unchanged, because they go
through the governors.

## 10. Migration

### 10.1 Live Ethereum mainnet governors (proven on a fork: `NoirLiveE2EFork`, `NoirSchemeLiveFork`)

No live contract needs a redeploy. All three governors accept any scheme through the owner-only
`setScheme` and pin a scheme per poll.

1. Deploy `NoirBallotChain` (2.37M gas), `ZKTranscriptLib` and `TallyVerifier` linked to it
   (4.90M, built with `FOUNDRY_PROFILE=noir`), and `NoirVotingScheme(owner, verifier, chain)`
   (2.42M).
2. Configure the scheme (owner):
   - `setGovernor(EpochGovernor | RotationGovernor | TakeoverGovernor, true)`
   - `setMinCountedWeight(RotationGovernor, 10_000_000)`, copying the live Zama configuration
   - `addKey(PK, custodyHash)` and `setDefaultKey(id)`
3. Swap the governors (owner `0x86Ee…ffDE`): `EpochGovernor.setScheme(noir)`,
   `RotationGovernor.setScheme(noir)`, `TakeoverGovernor.setScheme(noir)`.
4. Switch the keeper to `NoirTallyProver` and the web app to `noirVoteAdapter`. Both pick the
   scheme per poll from `epochScheme(token, epoch)` / the round's or proposal's pinned scheme. Old
   polls still point at Zama.

Polls already opened under the Zama scheme keep it (it is pinned per poll). Zama decryption needs
the relayer API key we do not have, so:

- Open epochs fall back to `defaultCause` after `tallyGrace`; their funds are paid.
- Rotation rounds stay `Closed`; the current cause continues.
- Takeovers expire.

To minimize that window, call `setScheme` just before an epoch boundary, so that only the epoch in
progress is affected. With 45-minute epochs this costs at most one epoch's vote, which already
falls back today.

Rotation rounds stay capped at 10 options: the cap is RotationGovernor's own constant, and only a
redeploy can lift it.

### 10.2 Base

The governors are redeployed on Base anyway. Deploy the Noir stack first and pass it as
`scheme_`. `Deploy.s.sol` currently deploys `ZamaVotingScheme`, whose constructor reverts on chain
8453, so the Base deploy script must take the Noir scheme instead. Rehearsed by `NoirBaseE2EFork`:

- the real EpochGovernor with a 32-option catalogue ballot, finalized and materialized to the real
  Endaoment org address on Base;
- the real RotationGovernor outcome poll with the live counted weight of 10M.

## 11. Open risks

- **Unaudited cryptographic code.**
  - The keystream is a single field element. That is fine for one plaintext element, but any
    format change needs review.
  - The vendored Poseidon2 Yul is unaudited.
  - bb nightly verifiers: pin versions and regenerate verifiers only through the script.
- **Verifier size margin.** 330 bytes under EIP-170 at 1 run. A bb upgrade can push it over;
  `NoirVerifierGas` fails loudly if it does.
- **Verification gas.** 2.52M per poll on Ethereum (about 2.5 times Zama's close and submit). It is
  negligible on Base. Options: an optimized ZK verifier (not available in this bb), multi-poll
  aggregation (WP8).
- **Tally reveal leaks small polls.** As with Zama, a tally poll's per-option counts give
  individual choices away (subset sums over the public weights). That is inherent to tally polls;
  outcome polls avoid it.
- **co-noir maturity and performance (L2)** are not measured; on 2026-11-09 the latest tagged
  release targets older Noir and bb.
- **No receipt-freeness** (vote selling): unchanged from Zama in practice.
- **Ballots cast with a stale key id** decrypt to garbage, which is the voter's loss. The web app
  must read the poll's pinned key (`tallyCursor().keyId`), not the default key.

## 12. Implementation plan (work packages)

Each package has a done-when; done marks what this branch already has.

| WP | Scope | Status / remaining |
|---|---|---|
| WP1 Circuits | `lib`, `ballot`, `tally` (B configurable), nargo tests | **Done** (17 tests). Remaining: fix B for Base (32 or 128); property tests (random ballots vs a TS reference); fuzz `winner_of` against `ZamaVotingScheme` semantics. |
| WP2 Solidity scheme + verifiers | `NoirVotingScheme`, `NoirBallotChain`, generated `TallyVerifier` (1 run), forge tests | **Done** (23 forge tests in `noir`, 2 in `noir-ir`). Remaining: a deploy script with the `noir`-profile verifier **plus the linked `ZKTranscriptLib`** and the scheme config; a `--sizes` check in CI; a gas snapshot; a slither/solhint pass. |
| WP3 Governor rehearsals | Live Ethereum fork (all three governors) and a Base fork (fresh governors) | **Done** (`NoirLiveE2EFork`: epoch, rotation, takeover; `NoirBaseE2EFork`: 32-option epoch, rotation outcome). Remaining: Base deploy script variant without Zama; third-party-token governor adaptation (block clock, delegation). |
| WP4 Web ballot builder | `noirVoteAdapter`, worker + lazy noir_js, `ballot.json` asset, read the pinned key and pollId through the private RPC; update `PRIVACY.md` (no relayer any more) | **Done** (branch `base/web`): `apps/web/src/lib/vote-adapter.ts` `noirVoteAdapter`, `src/lib/noir/` (worker, builder, assets), `public/noir/` (circuit, 8,193-point SRS slice so bb.js never fetches Aztec's CRS). Tests: unit (adapter, encoding, decrypt round trip with a test key and the fixture vectors, bb.js proof with the bundled SRS) and headless Chrome on the static build against a Base fork (`test/fork/noir-browser.fork.test.ts`): the deployed scheme accepts the ballots, a fork-only test key decrypts them. In-browser, bb.js 1 thread, M3: cold ballot 1.1–1.6 s (execute 130–195 ms, prove 0.86–1.19 s incl. start-up, verify 0.1 s), warm 0.9–1.3 s; the worker downloads 9.2 MB (4.8 MB gzipped) with the self-check proof, of which bb.js is 3.7 MB and the SRS 1 MB. Remaining: a click-through of the vote dialog on a fork with a launched token and a prepared ballot. |
| WP5 Keeper tally prover | `NoirTallyProver` replacing `createZamaDecryptor`; log reconstruction plus a chain check; batches; native bb in the container (pin the bb binary); secret loading; `dryRun`; metrics | **Done**: the Noir tally path is `services/publisher/src/keeper/noir.ts` with the prover in `packages/sdk/src/noir/`, a pinned native `bb` in the publisher image, and a Base keeper service rolled out by `infra/scripts/base-rollout.mjs` ([DEPLOYMENT.md](../DEPLOYMENT.md#base-production-8453)). |
| WP6 Key ceremony L0/L1 | Keygen tool, Shamir 2-of-3 backup, rotation runbook, `custody` hash format | **Done**: `services/publisher/scripts/noir-key.ts` and [NOIR_KEY_CEREMONY.md](../NOIR_KEY_CEREMONY.md) (formats, the 2-of-3 backup, recovery, rotation). |
| WP7 L2 co-noir evaluation | Pin `7d992613`; prove `tally` in REP3; check our Solidity verifier accepts it; measure time; DKG of `sk` shares | Not started. About 3–5 days. |
| WP8 Cost optimizations (Ethereum only) | Multi-poll aggregation proof, or recursion; an optimized ZK verifier when bb ships one | Optional on Base. |
| WP9 Audit prep | Freeze the formats, write a spec from this doc, threat model, invariants (chain integrity, one ballot per voter, outcome equivalence with Zama), x-ray report | After WP1–5. |

## 13. Reproducing

```bash
# circuits
cd circuits/voting && nargo test --workspace && nargo compile --workspace
scripts/bench-gates.sh                         # section 4.1
cd js && npm ci && node bench-bbjs.mjs && node bench-bbjs.mjs tally_b128 && node bench-bbjs.mjs --no-zk tally
node fixtures.mjs                              # forge fixtures (TEST key)
# contracts
cd contracts
FOUNDRY_PROFILE=noir forge test -vv            # scheme + verifier gas (section 4.3)
ETH_RPC_URL=https://ethereum-rpc.publicnode.com FOUNDRY_PROFILE=noir forge test --ffi -vv \
  --match-contract 'NoirLiveE2EFork|NoirSchemeLiveFork'   # live Ethereum governors
FOUNDRY_PROFILE=noir forge build && BASE_RPC_URL=https://mainnet.base.org \
  FOUNDRY_PROFILE=noir-ir forge test --ffi -vv  # Base fork rehearsal
```

`tally_b128` needs `target/tally_b128.json`: compile with `B = 128` and copy the artifact (see the
script header). In a git worktree, forge may try to clone submodules first; that is harmless.
