# Uniswap routing allowlist submission: VaradaHook and VaradaLiveHook on Base

Deployed on Base (chain 8453) on 2026-11-14, from block 57,393,212, by
`0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE`, which is also the owner and treasury. All 22
contracts are verified on Basescan. The full address list is in `contracts/deployments/8453.json`,
`8453-live.json` and `8453-manifest.json`.

| Contract | Base address |
| --- | --- |
| `VaradaHook` (weekly mode, flags `0x20C4`) | `0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4` |
| `VaradaLiveHook` (live mode, flags `0x20EC`) | `0x6197f64e9065Fb7fA3B1452A8651310035d620ec` |
| `VaradaFactory`, the only account that can create pools on either hook | `0x1d4615499863aBb668db5996BFAD0665a2F735b0` |
| `FeeConsolidatorV3` (fee routes, price guards, weekly fee holding) | `0xD010bFc2919CdF583ab23D2d7a0F3a17FB116246` |
| `V3SwapExecutor` (v3 hops of fee routes) | `0xe932f6ef7515fDB3197ECaD15a646E00502ee442` |
| `LiveDonationVault` (USDC ledger of live mode) | `0x9B5aeeaBCE4B3A50123C9271bA823d9435f73D82` |
| `RotationGovernor` (active cause of a live token) | `0x1dD9Ab1D7A989C49310ACFbe08b0FA33AF9967b5` |
| `QuoteRegistry` (WETH, cbBTC, NVDAc, AAPLc, MSTRc, GOOGLc) | `0xE42DAD597e67f5ba20a6e6A14BA7C4Ee39071ff1` |

Still to fill before sending: `<CONTACT_NAME>`, `<CONTACT_EMAIL>`, `<CONTACT_TG>`, `<REPO_URL>`.
No example tokens have been launched on Base yet. The swap evidence is the Base mainnet fork
rehearsal in section (b), which ran against the real Base Universal Router, Permit2 and the real
v3/v4 pools.

Two things to keep apart:

- The [Uniswap hooklist](https://github.com/Uniswap/hooklist) is only a **public registry**.
  Listing a hook there does **not** allowlist it for routing.
- Routing allowlisting is a separate request through
  [the Uniswap routing form](https://share.hsforms.com/15fMHwt6NTzuKuQdxw6nHwws8pgg).

Nothing has been submitted yet: no form, no issue and no pull request.

Same code as Ethereum mainnet: the hook sources (`VaradaHook.sol`, `VaradaLiveHook.sol`,
`src/hooks/**`, `FeeScheduleLib.sol`) and the consolidator have not changed since the mainnet
deployment record (`c3cac0f`, block 26,359,850). The mainnet hooks are
`0x598f7554542AEe910C8739C808cc090976A120c4` (weekly) and
`0xE128C345131e72d3E7A70ceAFbD260e90cCA60Ec` (live). Neither is in the hooklist yet (checked
2026-11-14).

---

## (a) What each hook does to a swap

### VaradaHook (weekly mode)

Source: `contracts/src/VaradaHook.sol`. It is built from the generic features `PoolInitGateHook`,
`TwapOracleHook`, `DecayingFeeHook` and `SwapFeeHook` (all in `contracts/src/hooks`).

**Pool.** A launched ERC-20 token paired with an allowlisted ERC-20 quote asset:

- fee `0x800000` (dynamic), tick spacing 200;
- one pool per token;
- the whole token supply sits in one single-sided position, held by `VaradaLpLocker`, which has no
  way to remove liquidity.

**Flags** (the lowest 14 bits of the address): `beforeInitialize | beforeSwap | afterSwap |
afterSwapReturnDelta`, mask `0x20C4`. The mainnet address ends in `...20c4`.

**What happens in a swap:**

1. `beforeSwap`:
   - The TWAP oracle records the pre-swap tick. It stores a checkpoint at most every 5 minutes and
     keeps 24 of them.
   - The hook returns the LP fee override: the token's base fee, flat, from 100 to 500 bps (1% to
     5%). It is charged on the input the usual v4 way and goes to the locked position (and from
     there to the fee consolidator).
2. `afterSwap`: while the anti-sniper surcharge is above zero, the hook takes it.
   - Rate: `sniperFeeStartBps` (at most 8000 bps = 80%), falling linearly to 0 over
     `sniperDecaySeconds` (at most 1 day) from the launch block, rounded up.
   - Base: the swap's unspecified amount (`ceil(amount * bps / 10_000)`).
   - Payment: the fee goes to the fee consolidator as ERC-20 tokens (`poolManager.take`), and the
     hook reports it with `consolidate(token, currency, amount)`.
   - Inside a swap the consolidator only records the amount. It does not swap.
   - Swaps whose `sender` is the consolidator itself pay no surcharge.
   - Once the window has ended, `afterSwap` returns zero at once: no take and no external call.
3. The launch UI keeps the surcharge off by default. When a creator turns it on, the UI suggests
   30% decaying over 5 minutes. 80% over 1 day is the contract maximum.

**Return delta** (`afterSwapReturnDelta` only; the surcharge is on the unspecified currency):

| Shape | Unspecified currency | Effect for the trader |
| --- | --- | --- |
| exact-in buy (quote in) | token (output) | receives `out - fee` tokens |
| exact-out buy (tokens out) | quote (input) | pays `in + fee` quote |
| exact-in sell (tokens in) | quote (output) | receives `out - fee` quote |
| exact-out sell (quote out) | token (input) | pays `in + fee` tokens |

So the surcharge is taken in the token or the quote, depending on the shape. The base LP fee is
always on the input.

**Maximum fee.** While the surcharge is at its highest, the trader pays the base fee (at most 5%)
on the input and up to 80% of the unspecified side. Each part rounds up.

### VaradaLiveHook (live mode)

Source: `contracts/src/VaradaLiveHook.sol`. It is built from `PoolInitGateHook` and
`FeeConversionHook` plus Varada glue for the fee itself.

**Pool.** Same shape as the weekly pool: dynamic fee, tick spacing 200, one pool per token,
single-sided launch position locked in `VaradaLpLocker`. The quote must be allowlisted, must have
a route to USDC, and must not be USDC itself.

**Flags:** `beforeInitialize | beforeSwap | afterSwap | beforeDonate | beforeSwapReturnDelta |
afterSwapReturnDelta`, mask `0x20EC`. The mainnet address ends in `...60ec`; bit 14 is outside the
14 flag bits.

**Fee model:**

- The LP fee is set to 0 on every swap (`beforeSwap` returns `OVERRIDE_FEE_FLAG | 0`), so the
  locked position earns nothing.
- The hook charges one fee, `b = baseFeeBps + launchSurcharge(now)`:
  - the base fee is 100 to 500 bps;
  - the surcharge is at most 8000 bps and decays linearly to 0 over at most 1 day from the launch
    block, rounded up (`FeeScheduleLib`);
  - so `b` is at most 8500 bps (85%) at the launch instant, and equals the base fee after the
    window.
- `b` is applied to the **gross quote flow** of the swap. The fee is **always in the quote
  currency**.

**Return delta**, all four shapes:

| Shape | Quote is | Where | Fee `f` | Effect for the trader |
| --- | --- | --- | --- | --- |
| exact-in buy (`A` quote in) | specified | `beforeSwap`, specified delta `+f` | `ceil(A*b/1e4)` (0 if it would be the whole input) | pays `A`; the pool swaps `A - f` |
| exact-out sell (`A` quote out) | specified | `beforeSwap`, specified delta `+f` | `ceil(A*b/(1e4-b))` (gross-up) | receives `A`; the pool pays out `A + f` |
| exact-in sell (tokens in, `G` quote out) | unspecified | `afterSwap`, unspecified delta `+f` | `ceil(G*b/1e4)` | receives `G - f` |
| exact-out buy (tokens out, `I` quote in) | unspecified | `afterSwap`, unspecified delta `+f` | `ceil(I*b/(1e4-b))` (gross-up) | pays `I + f` |

The gross-up keeps `f` equal to `b` of the gross flow in every shape. In the two shapes where the
quote is the specified currency, `afterSwap` requires a full fill. If a price limit or exhausted
liquidity stops the swap early, it reverts `PartialFillNotSupported(filled, expected)`.

**In-swap conversion** (`afterSwap`, `FeeConversionHook._convertOrHold`):

1. **Gas floor.** If a fee is due and less than `LIVE_GAS_REQUIRED = 770,317` gas is left, the
   swap reverts `InsufficientGas(required, left)`.
   - The value is `PRE_TRY_GAS 40,000 + INLINE_GAS_BUDGET 650,000 * 64/63 + FALLBACK_RESERVE
     70,000`.
   - The check does not depend on state, so `eth_estimateGas` finds it. The donation is never
     skipped silently.
2. **Accounting mint.** The hook mints itself `f` ERC-6909 claims of the quote. This is pure
   accounting: the `+f` return delta cancels it.
3. **Synced-currency check.** If the pool manager has a synced currency (a router between `sync`
   and `settle`), the hook holds the fee instead of converting it.
4. **Conversion attempt.** Otherwise the hook makes a gas-capped self call with exactly
   `INLINE_GAS_BUDGET` (650,000 gas) and a bare `catch`. Inside that call:
   - the fee consolidator burns the claims;
   - it swaps them along the quote's registry route to USDC, at most 3 hops. A hop can be a
     hookless v4 pool or a Uniswap v3 pool (through `V3SwapExecutor`); a hooked v4 hop reverts
     `HookedRouteHop` in a swap;
   - every hop must pass the consolidator's tighter in-swap guards against its reference tick (by
     default 300 ticks of deviation and 100 bps of slippage) and must fill completely;
   - the USDC is paid to the `LiveDonationVault`, which credits the cause active at that moment.
     This may include a capped push to the charity.
5. **Hold and retry.** If anything in that call fails, the whole frame is rolled back. The claims
   stay with the hook as `heldRaw(token, causeId)` and `FeeTaken(converted = false, reason)` is
   emitted. Anyone can convert them later with `retryHeld(token, causeId, amount)`, outside any
   swap.

**Reentrancy.** A transient lock is set in `beforeSwap` and cleared in `afterSwap`.

- A nested swap on any live pool, for example from route or vault code, reverts `SwapReentered`.
- Every `donate` to a live pool reverts `DonateNotAllowed`.
- These are the only reverts the hook adds to a swap: `InsufficientGas`,
  `PartialFillNotSupported` and `SwapReentered`.

### Common to both hooks

- **No `hookData`.** Neither hook reads it, so swaps with empty `hookData` behave exactly as
  described above. The generic `BaseHook` passes it through and no feature decodes it.
- **No admin and no upgrades:**
  - no owner, no proxy, no `delegatecall`, no `selfdestruct`;
  - the per-token fee terms are written once by the factory (`configureToken`, factory only, once
    per token) and frozen;
  - the weekly hook records no pool admin, so the generic setters `setDecayingFee`, `setSwapFee`
    and `transferPoolAdmin` always revert `NotPoolAdmin`.

  The off-hook contracts they call do have an owner (see section e): the consolidator and the
  quote registry are `Ownable2Step`, owned by `0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE`.
- **Pool creation is restricted to the factory.**
  - Weekly: `PoolInitGateHook` with the factory as the only initializer; any other caller reverts
    `InitializerNotAllowed`.
  - Live: any other caller reverts `InvalidPool`.
  - Both enforce one pool per token, a dynamic-fee key and exactly one configured side.
  - Adding liquidity is not gated (neither hook has liquidity flags). Live pools pay LPs nothing.
- **The trader's quote is deterministic.** The fee depends only on three things: the swap amounts,
  the token's frozen config, and `block.timestamp` (only while the surcharge decays).
  - The live in-swap conversion moves only the hook's own claims. Success or failure changes where
    the fee ends up (credited USDC or held claims), never the trader's amounts.
  - The weekly consolidator call only records the fee.
  - So a `V4Quoter` simulation equals execution in the same block. This was verified to the wei on
    a mainnet fork for both hooks ([SWAP.md](../SWAP.md)).
  - Across blocks, a decaying surcharge can only lower the fee, so the execution can only be
    better than the quote. The slippage limit covers it.
  - Quotes must come from a simulation (`V4Quoter`, `eth_call`), not from offline tick math. The
    fee is not the pool's LP fee, and for live pools the LP fee is 0.

---

## (b) Measured gas

### Commands

```sh
cd contracts
# four swap shapes per hook, and the minimum gas limit of the live hook (new suite)
forge test --match-path test/live/SwapShapesGas.t.sol -vv
# existing live budgets, routes, failure paths and weekly baseline
forge test --match-path test/live/LiveGas.t.sol -vv
```

`test/live/SwapShapesGas.t.sol` was added for this submission. It uses the same method as the
existing `LiveGas.t.sol`:

- storage is made cold with `vm.cool` to approximate a fresh transaction;
- the figure is call gas from the test contract into the v4 `PoolSwapTest` router;
- that excludes the 21k intrinsic cost, Universal Router decoding and Permit2.

The fixtures are mocks of the real contracts: mock tokens, a v4 pool manager deployed in the test,
and mocked Endaoment orgs. On Base, real token contracts and the Universal Router add overhead.

Two notes on the forge output:

- `forge test --gas-report` is not useful here. It only attributes gas to top-level calls from the
  test (the hook callbacks appear only when a test pranks the pool manager).
- `--gas-report` runs each call as its own transaction. That clears transient storage between
  calls, so two lock tests in `VaradaLiveHook.t.sol` fail under it
  (`test_swapReentered_onNestedLivePoolSwap`, `test_composition_retryDuringSwapLockIsBusy`). Both
  pass in a normal run. This comes from the gas-report mode, not from the hook.

### VaradaHook (weekly)

Each measured swap is 10 minutes after the previous one, so each also writes a TWAP checkpoint
(the oracle's worst case).

| Shape | No surcharge (after the window) | Surcharge active (80% over 1 day, 4 h in) |
| --- | ---: | ---: |
| buy, exact-in (1 quote) | 148,287 | 194,875 |
| buy, exact-out (100 tokens) | 120,362 | 220,785 |
| sell, exact-in (100 tokens) | 137,276 | 186,455 |
| sell, exact-out (0.05 quote) | 119,417 | 166,035 |

While the surcharge is active it adds about 45k to 100k. That covers the token `take` to the
consolidator and the `consolidate` call, which checks the balance and writes the held amount. Once
the window ends, the hook's swap path is the oracle write and the fee override only.
`LiveGas.t.sol` `test_gas_weeklyBaseline` gives 148,249 for the same exact-in buy.

### VaradaLiveHook (live)

Base fee of 300 bps and a one-hop route (quote to USDC), unless noted otherwise.

| Shape | Credit only (push threshold not reached) | Push to the charity on every swap |
| --- | ---: | ---: |
| buy, exact-in (1 quote) | 310,240 | 416,607 |
| buy, exact-out (100 tokens) | 308,108 | 414,475 |
| sell, exact-in (100 tokens) | 307,956 | 414,323 |
| sell, exact-out (0.05 quote) | 310,315 | 416,682 |

**Minimum gas limit** for the call into the test router (binary search). This is the limit the
swap needs, not the gas it uses:

| Shape | Minimum limit |
| --- | ---: |
| buy, exact-in | 860,428 |
| buy, exact-out | 858,198 |
| sell, exact-in | 860,031 |
| sell, exact-out | 862,484 |
| 3-hop route with a push (`LiveGas.t.sol`) | 860,428 |

The limit is about 0.86M in every case because it is set by the `LIVE_GAS_REQUIRED` check, not by
the route. Through the Universal Router, one more call frame adds a little to it. Base bills the
gas used, not the limit.

Other paths, from `LiveGas.t.sol`:

| Path | Gas |
| --- | ---: |
| fee rounds to zero (dust swap, no conversion) | 137,468 |
| first swap of a new cause bucket | 383,649 |
| swap that crosses the push threshold | 458,345 |
| WETH quote (route with an unwrap hop) | 353,464 |
| 3-hop route with an unwrap | 461,641 |
| 3-hop route with a push | 568,008 |
| conversion refused by the consolidator, fee held | 242,154 |
| conversion stopped by the deviation guard, fee held | 226,557 |
| synced currency, fee held without an attempt | 218,454 |
| undeployed org (push deferred) | 310,391 |

**Budgets** (`test_gas_budgets`):

| Item | Gas |
| --- | ---: |
| `convertClaims`, 1 hop | 147,221 |
| `convertClaims`, 3 hops and an unwrap | 312,562 |
| `creditLive` | 40,888 |
| `executePush` | 168,569 |
| worst in-swap conversion estimate | 603,450 |
| `INLINE_GAS_BUDGET` | 650,000 |
| `PUSH_GAS_BUDGET` | 220,000 |
| `LIVE_GAS_REQUIRED` | 770,317 |

`test_gas_minimumLimit_survivesHostileOrg` checks that at the minimum limit, a charity address
that burns all the gas forwarded to it still cannot make the trader's swap fail.

### End-to-end reference (Universal Router, Ethereum mainnet fork)

These figures are transaction gas from [SWAP.md](../SWAP.md), measured with the real Universal
Router, Permit2 and V4Quoter, and they include the 21k intrinsic cost:

| Swap | Gas |
| --- | ---: |
| weekly token, buy with 1 ETH (ETH, WETH, token; surcharge active) | 471k |
| weekly token, sell | 387k |
| live token (WETH quote), buy with 1 ETH | 610k |
| live token, sell | 533k |

### Base mainnet fork rehearsal (real Base Universal Router)

`test/fork/BaseRehearsalFork.t.sol` deploys with `DeployBase` exactly as broadcast, registers the
quotes with `ConfigureBaseQuotes`, launches one weekly and one live token on WETH and on AAPLc, and
runs all four shapes through the deployed Base Universal Router (`V4_SWAP`, Permit2, empty
`hookData`). Universal Router call gas (no 21k intrinsic cost, no calldata), cold accounts:

| Hook / quote | buy exact-in | buy exact-out | sell exact-in | sell exact-out |
| --- | ---: | ---: | ---: | ---: |
| Weekly, WETH | 201,391 | 127,770 | 145,484 | 129,047 |
| Weekly, AAPLc | 200,769 | 128,029 | 145,135 | 127,817 |
| Live, WETH (1 v3 hop + push) | 513,509 | 511,432 | 511,923 | 514,326 |
| Live, AAPLc (1 v3 hop + push) | 513,855 | 512,605 | 512,488 | 514,064 |

The weekly exact-in buy includes writing a new TWAP checkpoint. Every live figure includes the
in-swap USDC conversion, the vault credit and the push to the real Endaoment org. In every shape the
fee was converted inside the swap and nothing was held.

```sh
cd contracts && BASE_RPC_URL=https://mainnet.base.org forge test --match-path test/fork/BaseRehearsalFork.t.sol -vv
```

---

## (c) Hooklist JSON

The values follow `.claude/prompts/analyze-hook.md` in Uniswap/hooklist, read on 2026-11-14.

Applying its rules to both hooks:

- **Flags.** Decoded from the address bits and checked against `getHookPermissions()`.
- **`dynamicFee: true`.** `beforeSwap` returns an LP fee override (`lpFeeOverride` with
  `OVERRIDE_FEE_FLAG`), and the pool key uses the dynamic-fee flag.
- **`upgradeable: false`.** No proxy, no `delegatecall`, no `selfdestruct`, and no mutable
  implementation address.
- **`requiresCustomSwapData: false`.** `hookData` is never decoded, and empty `hookData` swaps
  work.
- **`vanillaSwap: false`.** The fee is dynamic, the hooks return deltas, the weekly hook transfers
  tokens and calls the consolidator, and the live hook makes nested `poolManager.swap` calls during
  `afterSwap`.
- **`swapAccess: "none"`.** `beforeSwap` never gates on caller, time or an admin flag.
  - The live hook's `SwapReentered` is a reentrancy lock that only fires for a nested swap during
    a live swap.
  - Its `InsufficientGas` depends on the gas limit, not on who swaps or when.
  - The surcharge is a time-based fee, not a time window: swaps are open from the first block.
- **`auditUrl: ""`.** No third-party audit exists (section d).
- **`deployer`.** The EOA that sends the deploy transactions. Both hooks are placed through the
  CREATE2 deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` with a mined salt, so Basescan may
  show that factory as the creator.

`hooks/base/0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4.json`:

```json
{
  "hook": {
    "address": "0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4",
    "chain": "base",
    "chainId": 8453,
    "name": "VaradaHook",
    "description": "Weekly-mode hook of the Varada charity token launchpad. Factory-only pools (token vs allowlisted quote, one per token) with a fixed dynamic LP fee of 1-5%, a TWAP oracle, and an optional anti-sniper surcharge (at most 80%, decaying linearly to 0 within at most 1 day of launch) taken on the unspecified side in afterSwap and sent to the fee consolidator. No owner, no upgrades, no hookData.",
    "deployer": "0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE",
    "verifiedSource": true,
    "auditUrl": ""
  },
  "flags": {
    "beforeInitialize": true,
    "afterInitialize": false,
    "beforeAddLiquidity": false,
    "afterAddLiquidity": false,
    "beforeRemoveLiquidity": false,
    "afterRemoveLiquidity": false,
    "beforeSwap": true,
    "afterSwap": true,
    "beforeDonate": false,
    "afterDonate": false,
    "beforeSwapReturnsDelta": false,
    "afterSwapReturnsDelta": true,
    "afterAddLiquidityReturnsDelta": false,
    "afterRemoveLiquidityReturnsDelta": false
  },
  "properties": {
    "dynamicFee": true,
    "upgradeable": false,
    "requiresCustomSwapData": false,
    "vanillaSwap": false,
    "swapAccess": "none"
  }
}
```

`hooks/base/0x6197f64e9065Fb7fA3B1452A8651310035d620ec.json`:

```json
{
  "hook": {
    "address": "0x6197f64e9065Fb7fA3B1452A8651310035d620ec",
    "chain": "base",
    "chainId": 8453,
    "name": "VaradaLiveHook",
    "description": "Live-donation hook of the Varada charity token launchpad. Factory-only pools with LP fee 0; every swap pays a quote-side fee (1-5% base plus a launch surcharge of at most 80% decaying to 0 within 1 day) via before/afterSwap return deltas, converted to USDC inside the swap through hookless v4 or v3 pools under price guards, or held for a permissionless retry. Needs ~770k gas left at afterSwap. No owner, no upgrades, no hookData; donations revert.",
    "deployer": "0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE",
    "verifiedSource": true,
    "auditUrl": ""
  },
  "flags": {
    "beforeInitialize": true,
    "afterInitialize": false,
    "beforeAddLiquidity": false,
    "afterAddLiquidity": false,
    "beforeRemoveLiquidity": false,
    "afterRemoveLiquidity": false,
    "beforeSwap": true,
    "afterSwap": true,
    "beforeDonate": true,
    "afterDonate": false,
    "beforeSwapReturnsDelta": true,
    "afterSwapReturnsDelta": true,
    "afterAddLiquidityReturnsDelta": false,
    "afterRemoveLiquidityReturnsDelta": false
  },
  "properties": {
    "dynamicFee": true,
    "upgradeable": false,
    "requiresCustomSwapData": false,
    "vanillaSwap": false,
    "swapAccess": "none"
  }
}
```

Both descriptions are under the schema's 500-character limit. Set `verifiedSource` from the
Basescan result: the hooklist bot sets it from the explorer API in any case.

---

## (d) Answers for the routing form

The form's exact fields are not public in the repo, so these answers are grouped by what such
forms ask. Copy each one into the field that matches.

**Project name.** Varada

**Project description.** Varada is a charity token launchpad. A factory launches a token, pairs it
with an allowlisted quote asset in a Uniswap v4 pool, and locks the full supply as single-sided
liquidity that can never be removed. Trading fees go to nonprofits (through Endaoment) chosen by
token holders. There are two hooks:

- `VaradaHook` (weekly mode): fees accumulate and holders vote on a cause each cycle.
- `VaradaLiveHook` (live mode): each swap's fee is converted to USDC inside the swap and credited
  to the cause that is active at that moment.

**Contact.** `<CONTACT_NAME>`, `<CONTACT_EMAIL>`, Telegram `<CONTACT_TG>`

**Chain.** Base, chain ID 8453

**Hook addresses:**

- `VaradaHook`: `0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4`
- `VaradaLiveHook`: `0x6197f64e9065Fb7fA3B1452A8651310035d620ec`
- Pool creation for both is restricted to `VaradaFactory` `0x1d4615499863aBb668db5996BFAD0665a2F735b0`.

**Verified source:**

- `https://basescan.org/address/0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4#code`
- `https://basescan.org/address/0x6197f64e9065Fb7fA3B1452A8651310035d620ec#code`
- Source repository: `<REPO_URL>` (MIT). Hook code: `contracts/src/VaradaHook.sol`,
  `contracts/src/VaradaLiveHook.sol`, `contracts/src/hooks/`.

**Uniswap contracts used.** PoolManager `0x498581fF718922c3f8e6A244956aF099B2652b2b`,
PositionManager `0x7c5f5a4bbd8fd63184577525326123b519429bdc`, Universal Router
`0x6ff5693b99212da76ad316178a184ab56d299b43`, v3 factory
`0x33128a8fC17869897dcE68Ed026d694621f6FDfD` (for v3 hops in fee conversion routes).

**Hook behaviour summary.** Paste from section (a), or:

> VaradaHook: dynamic LP fee fixed per token at 1-5%, plus an optional launch surcharge (at most
> 80%, linear decay to 0 within at most 1 day) taken in afterSwap on the unspecified currency
> through afterSwapReturnDelta. No nested swaps.
>
> VaradaLiveHook: LP fee 0. A quote-side fee of base 1-5% plus a launch surcharge (total at most
> 85% at launch, decaying to the base within 1 day) is taken through before/afterSwap return
> deltas. It is converted to USDC inside afterSwap by nested swaps through hookless v4 or v3 pools
> under price guards, or held for a permissionless retry if that fails. Needs about 770k gas left
> at afterSwap (a gas limit of about 0.86M); the swap uses about 0.31-0.57M.
>
> Both: no hookData, no owner, not upgradeable, factory-only pool creation, and the trader's
> amounts equal the V4Quoter simulation.

**Fees and maximums.** See the fee rows in section (a).

- Weekly: LP fee 100-500 bps, plus a surcharge of at most 8000 bps decaying to 0 over at most
  86,400 s.
- Live: total fee at most 8500 bps at launch, falling to the 100-500 bps base within at most
  86,400 s.

**Dynamic fee.** Yes (LP fee override in `beforeSwap`).

**Custom hookData required.** No.

**Upgradeable or admin keys on the hook.** No. The per-token terms are immutable after launch.

**Audit status.** Not audited by a third party. The repository's `docs/SECURITY.md` records three
AI-assisted reviews run by the team:

- 2026-11-06, `19b050a`: core contracts;
- 2026-11-06, `e3b7d39`: targeted side reviews;
- 2026-11-07, `c1d3c4c`: a one-pass scan of the whole repository, including both hooks and the
  generic hooks.

Every finding from those reviews is fixed. There was no audit firm, no contest and no bug bounty.
The Uniswap v3 hops in fee conversion routes were added after those reviews and have only tests
and fork tests. Testing:

- unit, fuzz and invariant suites, including `LiveInvariants.t.sol`, `LiveFactoryInvariants.t.sol`
  and `ConsolidatorInvariants.t.sol`;
- fork suites against the real Uniswap v4 contracts on Ethereum mainnet.

There is no audit report to link.

**Example pools.** None on Base yet. Pool keys have this shape (sort the currencies by address;
`poolId = keccak256(abi.encode(key))`, also emitted in `TokenCreated`):

```
weekly: { currency0, currency1, fee: 8388608 (0x800000), tickSpacing: 200,
          hooks: 0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4 }
live:   { currency0, currency1, fee: 8388608 (0x800000), tickSpacing: 200,
          hooks: 0x6197f64e9065Fb7fA3B1452A8651310035d620ec }
```

**Test transactions.** None on Base yet; the four-shape results are from the Base mainnet fork
rehearsal in section (b), which reviewers can re-run with one command.

**Anything else.** Live pools need a higher gas limit than gas used (section e). Quote with the
V4Quoter and use `eth_estimateGas`, not a fixed per-hop gas figure.

---

## (e) Reviewer concerns and honest answers

**1. The live hook swaps through other pools inside the trader's swap.**

Yes. In `afterSwap` the fee consolidator makes up to 3 exact-input swaps along the quote's
registry route. That route is set by the owner of `QuoteRegistry` and can only contain hookless
v4 pools and Uniswap v3 pools; hooked v4 hops revert in a swap. What bounds it:

- the swaps are capped at 650,000 gas;
- every hop needs a full fill and must pass the in-swap guards: by default at most 300 ticks from
  the reference tick and at most 100 bps of slippage, never looser than the retry bounds;
- if any of that fails, the frame rolls back and the fee is held. The trader's amounts never
  change.

One effect a router must know about: if the trader's route also goes through one of the
conversion pools (for example token to WETH, then WETH to USDC, where WETH/USDC is also the fee
route), the conversion runs between the two hops. It moves that pool by the fee amount, against
the trader's later hop. A `V4Quoter` simulation of the whole route includes this. Per-pool offline
math does not.

What the code guarantees:

- the conversion never leaves a currency synced. The hook does not call `sync`; a v3 hop inside
  the consolidator calls `sync` and `settle` within the same hop;
- it holds the fee instead of converting while a router has a currency synced;
- it cannot be re-entered from route code (`SwapReentered`);
- donations to live pools revert.

**2. The launch surcharge is high.**

It is up to 80% (85% total on live pools), but only near launch:

- it decays linearly to 0 over at most 24 hours (the UI suggests 30% over 5 minutes);
- it is set once by the creator at launch, and nobody can raise it afterwards;
- `currentFeeBps(token)` shows it on both hooks, and the quoter includes it;
- the decay can only lower the fee between quote and execution.

Its purpose is to stop snipers buying the launch supply cheaply in the launch block, and the
proceeds go to the cause pool. If routing should avoid the window, routers can skip Varada pools
while `currentFeeBps(token) > baseFeeBps`, or for 24 h after the pool's initialization.

**3. Gas.**

Weekly swaps cost about 120k-150k after the surcharge window and 166k-221k during it.

Live swaps use about 0.31M (one hop, credit only) to 0.57M (three hops and a push). They also need
a gas limit of about 0.86M, because `afterSwap` requires 770,317 gas left before it attempts the
conversion. Why the floor exists: without it, a router could pass just enough gas for the swap
and too little for the conversion, and the donation would be skipped silently. With it,
`eth_estimateGas` returns a working limit and the swap reverts `InsufficientGas` otherwise.

Integrators should take the limit from `eth_estimateGas` and must not cap it at the gas used. On
Base only the gas actually used is paid.

**4. The weekly hook makes an external call in the swap.**

During the surcharge window, `afterSwap` takes the surcharge as tokens to the consolidator and
calls `consolidate`, which only records the amount. Known limits, from `docs/SECURITY.md`:

- A revert in `consolidate` reverts the swap.
  - The consolidator owner removing the hook as a source would do this.
  - So would a quote token whose balance shrinks; such tokens must not be allowlisted.
  - After the window there is no call at all.
- An exact-output buy during the window takes the quote surcharge before the trader settles. This
  needs the pool manager to hold enough of that quote asset. On Base the pool manager holds large
  WETH and USDC balances, but a thin quote asset can make that shape revert.

**5. Admin influence.**

The hooks have no admin. Owner-set parameters of the consolidator and the quote registry (routes,
reference ticks, in-swap bounds, sources, quote allowlist) affect live conversion: at worst, fees
are held. For weekly pools, a source removal makes surcharge-window swaps revert (point 4).

Neither can change a trader's price, fee or amounts, and neither can stop swaps on a pool after the
surcharge window.

**6. Partial fills.**

Exact-in buys and exact-out sells on live pools (the shapes where the quote is the specified
currency) revert `PartialFillNotSupported` if a price limit stops the swap early. Routers that use
the extreme price limits (`MIN_SQRT_PRICE + 1` and `MAX_SQRT_PRICE - 1`) and rely on
`amountOutMinimum` are not affected.

### Fallback if Uniswap objects to the in-swap conversion

The conversion feature already holds a fee whenever conversion fails. The fallback makes holding
the only in-swap behaviour:

- `afterSwap` mints the fee as ERC-6909 claims to the hook and adds them to `heldRaw(token,
  causeId)`, attributed to the cause active at that moment;
- the swap makes no nested swap, has no gas floor and no try/catch;
- its gas would be close to the "fee held" paths measured above (about 218k to 242k, including
  the attempt and its event), which is less than today's converted paths.

A permissionless batched call then converts the held claims outside any swap. The pieces exist
today:

- `retryHeld(token, causeId, amount)`;
- the consolidator's retry route and bounds;
- the `LIVE_GAS_REQUIRED` constant would go away.

What is missing is a batch entry point that loops over `(token, causeId)` buckets, and a keeper.
Anyone could call it.

| Trade-off | Detail |
| --- | --- |
| Donation is delayed | Credited at the batch, not in the swap. Rotation attribution is unchanged, because the bucket records the cause active when the fee was earned. |
| Someone must run the batches | The gas is paid by whoever calls them. |
| Retries use the wider retry bounds | Today any caller can choose a retry's timing; this is an open lead in `docs/SECURITY.md`. |

The weekly hook already works this way: no nested swap, held and settled later. Because the hooks
are not upgradeable, the fallback is a new `VaradaLiveHook` deployment with a new address (a source
change and a new factory wiring). It would need its own tests and review. Weekly mode is not
affected.

---

## (f) Post-deploy checklist

1. **Verify on Basescan.** Done 2026-11-14: all 20 forge-deployed contracts plus `TallyVerifier` and `ZKTranscriptLib`. Verify both hooks with exact compiler settings: solc 0.8.26, via-IR,
   optimizer 200 runs, EVM cancun, constructor arguments from the deploy record. Also verify the
   factory, consolidator, vault and locker, so a reviewer can follow every external call.

   ```sh
   forge verify-contract 0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4 src/VaradaHook.sol:VaradaHook --chain 8453 \
     --constructor-args $(cast abi-encode "c(address,address,address)" 0x498581fF718922c3f8e6A244956aF099B2652b2b 0x1d4615499863aBb668db5996BFAD0665a2F735b0 0xD010bFc2919CdF583ab23D2d7a0F3a17FB116246) --watch
   forge verify-contract 0x6197f64e9065Fb7fA3B1452A8651310035d620ec src/VaradaLiveHook.sol:VaradaLiveHook --chain 8453 \
     --constructor-args $(cast abi-encode "c(address,address,address,address,address)" 0x498581fF718922c3f8e6A244956aF099B2652b2b 0x1d4615499863aBb668db5996BFAD0665a2F735b0 0xD010bFc2919CdF583ab23D2d7a0F3a17FB116246 0x1dD9Ab1D7A989C49310ACFbe08b0FA33AF9967b5 0x9B5aeeaBCE4B3A50123C9271bA823d9435f73D82) --watch
   ```

2. **Check the flags.** The lowest 14 bits must be `0x20C4` (weekly) and `0x20EC` (live). Check
   with `python3 -c "print(hex(int('<addr>', 16) & 0x3FFF))"`.
3. **Seed the route references.** Done 2026-11-14 by `ConfigureBaseQuotes` (all six quotes registered). Run `FeeConsolidator.seedReferences` for every quote route. Until
   then every route hop reverts, so every live conversion and every weekly fee stays held
   (`docs/SECURITY.md`, operational requirement 2). Swaps still succeed.
4. **Example launches.** Skipped for now by decision (2026-11-14). The catalogue (v2, root
   `0xc7c1…1e91`) and the default cause (Wikimedia) are set on Base, so a launch works when wanted.
5. **Example swaps.** Skipped with step 4; section (b) has the Base fork figures for all shapes.
6. **Base numbers.** Done: section (b), Base mainnet fork rehearsal.
7. **Submit the hooklist issues**, one per hook, with the
   [Submit a Hook](https://github.com/Uniswap/hooklist/issues/new?template=submit-hook.yml)
   template:

   | Field | VaradaHook | VaradaLiveHook |
   | --- | --- | --- |
   | Chain | `base` | `base` |
   | Hook Address | `0xfee83Bf58FF3bDA45a4151bcBA7eFFF20505E0c4` | `0x6197f64e9065Fb7fA3B1452A8651310035d620ec` |
   | Hook Name | `VaradaHook` | `VaradaLiveHook` |
   | Description | the `description` string from section (c) | the `description` string from section (c) |
   | Deployer Address | `0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE` | `0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE` |
   | Audit URL | leave empty (no third-party audit) | leave empty (no third-party audit) |

   The bot reads the verified source from Basescan, so step 1 must be done first. Check its PR
   against the JSON in section (c).
8. **Submit the routing form** with the answers in section (d), the filled-in addresses and
   transaction hashes, a link to this page, and the hooklist PR links.
9. **Optionally, list the Ethereum mainnet hooks too** (`0x598f...20c4`, `0xE128...60Ec`) with the
   same template (chain `ethereum`), once their Etherscan verification is confirmed.
