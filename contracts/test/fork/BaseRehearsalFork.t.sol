// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test, Vm} from "forge-std/Test.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {LPFeeLibrary} from "v4-core/libraries/LPFeeLibrary.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";

import {ConfigureBaseQuotes} from "../../script/ConfigureBaseQuotes.s.sol";
import {DeployBase} from "../../script/DeployBase.s.sol";
import {CauseCatalog} from "../../src/CauseCatalog.sol";
import {CauseRegistry} from "../../src/CauseRegistry.sol";
import {DonationDistributor} from "../../src/DonationDistributor.sol";
import {EpochGovernor} from "../../src/EpochGovernor.sol";
import {FeeConsolidator} from "../../src/FeeConsolidator.sol";
import {FeeConsolidatorV3} from "../../src/FeeConsolidatorV3.sol";
import {FeeVault} from "../../src/FeeVault.sol";
import {LiveDonationVault} from "../../src/LiveDonationVault.sol";
import {QuoteRegistry} from "../../src/QuoteRegistry.sol";
import {RotationGovernor} from "../../src/RotationGovernor.sol";
import {VaradaFactory} from "../../src/VaradaFactory.sol";
import {VaradaLiveHook} from "../../src/VaradaLiveHook.sol";
import {VaradaLpLocker} from "../../src/VaradaLpLocker.sol";
import {NoirVotingScheme} from "../../src/governance/NoirVotingScheme.sol";
import {DonationAsset} from "../../src/interfaces/IDonationAsset.sol";
import {IEpochGovernor} from "../../src/interfaces/IEpochGovernor.sol";
import {ILiveDonationVault} from "../../src/interfaces/ILiveDonationVault.sol";
import {RotationPeriod} from "../../src/interfaces/IRotationGovernor.sol";
import {IVaradaFactory} from "../../src/interfaces/IVaradaFactory.sol";
import {IEndaomentOrgFundFactory} from "../../src/interfaces/external/IEndaomentOrgFundFactory.sol";
import {IUniswapV3Factory} from "../../src/interfaces/external/IUniswapV3.sol";
import {V3RouteLib} from "../../src/libraries/V3RouteLib.sol";
import {MockERC20} from "../consolidator/ConsolidatorMocks.sol";
import {CatalogPublish} from "../utils/CatalogFixture.sol";

interface IWETH9Rehearsal {
    function deposit() external payable;
}

interface IPermit2Rehearsal {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @dev `V4Router` single-hop params as deployed in the Base Universal Router (v4 launch build,
///      no per-hop price limit). The newer periphery adds `minHopPriceX36`; `_swap` tries this
///      layout first and falls back to the newer one.
struct ExactInSingleV0 {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountIn;
    uint128 amountOutMinimum;
    bytes hookData;
}

struct ExactOutSingleV0 {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountOut;
    uint128 amountInMaximum;
    bytes hookData;
}

struct ExactInSingleV1 {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountIn;
    uint128 amountOutMinimum;
    uint256 minHopPriceX36;
    bytes hookData;
}

struct ExactOutSingleV1 {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountOut;
    uint128 amountInMaximum;
    uint256 minHopPriceX36;
    bytes hookData;
}

/// @notice End-to-end Base mainnet-fork rehearsal of the production rollout, in order:
///          1. `DeployBase.deployAll` as the real deployer 0x86Ee…ffDE (owner = treasury), with the
///             real Noir decryptor public key and the 45-minute test cycle;
///          2. `ConfigureBaseQuotes.applyAll` from `script/config/base-routes.json`, executed
///             with the deployer as `msg.sender` (the script's code runs at the owner address,
///             as the keystore signer would send it);
///          3. as the owner: a catalogue version (Wikimedia + a fresh org in the launch focus), the
///             two causes and the weekly fallback cause, as the mainnet fork tests do;
///          4. weekly and live launches against WETH and against AAPLc (Coinbase tokenized Apple,
///             an RWA quote), each traded in all four shapes through the real Base Universal
///             Router (`V4_SWAP`, Permit2), with the gas of every shape logged;
///          5. weekly: LP fees reach the consolidator and the vault as USDC (10/90 split), the
///             epoch's Noir poll opens with the default key, a ballot is cast, no keeper tallies,
///             and after `tallyGrace` the epoch falls back to the default cause and is settled
///             and distributed into the real Endaoment org on Base;
///          6. live: every swap's fee is converted to USDC inside the swap and credited (and,
///             with threshold 0, pushed) to the token's active cause, or held and then retried.
/// @dev   AAPLc is a B20 native token (code `0xef`) that Foundry's EVM cannot execute. As in
///        `BaseQuotesForkTest`, every B20 quote of the routes file is replaced by an ERC-20
///        stand-in at its address, holding the real pool manager's and the route pools' real
///        balances (read from the node with `eth_call`). Pools, prices and liquidity are real.
///        Skipped when BASE_RPC_URL is unset:
///          BASE_RPC_URL=https://mainnet.base.org forge test \
///            --match-path test/fork/BaseRehearsalFork.t.sol -vv
contract BaseRehearsalForkTest is Test, DeployBase {
    using PoolIdLibrary for PoolKey;

    address internal constant DEPLOYER = 0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE;
    uint256 internal constant PK_X =
        0x2256777c4da8e9bc8cc7801092436456dc7cba8f6b4f91204b34d6b2cc8d85ff;
    uint256 internal constant PK_Y =
        0x13a5df3a44f8e1264605a7d3528d540e69e459c4b836477b309b484cc6234815;

    address internal constant UNIVERSAL_ROUTER = 0x6fF5693b99212Da76ad316178A184AB56D299b43;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant AAPLC = 0xb200000000000000000000C2e324d24d7eEcd1fb;
    address internal constant WETH_USDC_V3 = 0xd0b53D9277642d899DF5C87A3966A349A798F224;
    address internal constant AAPLC_USDC_V3 = 0x97F35d1E92795327614BE000cd18cba1Be2c1931;
    string internal constant ROUTES = "script/config/base-routes.json";

    // Wikimedia Foundation (EIN 200049703): an Endaoment org deployed on Base at the same address
    // as on Ethereum (the org factory is deterministic across chains).
    bytes32 internal constant WIKI_ORG = bytes32("200049703");
    address internal constant WIKI_ADDR = 0xe5F123750FcEa2D82b1441048F1A431FDD3D2Dc1;
    bytes32 internal constant WIKI_CAUSE = keccak256(abi.encode(WIKI_ORG));
    // Synthetic EIN, never deployed.
    bytes32 internal constant FRESH_ORG = bytes32("999000111");
    bytes32 internal constant FRESH_CAUSE = keccak256(abi.encode(FRESH_ORG));

    uint8 internal constant V4_SWAP = 0x10;
    uint8 internal constant SWAP_EXACT_IN_SINGLE = 0x06;
    uint8 internal constant SWAP_EXACT_OUT_SINGLE = 0x08;
    uint8 internal constant SETTLE_ALL = 0x0c;
    uint8 internal constant TAKE_ALL = 0x0f;

    Deployment internal d;
    LiveDeployment internal l;
    address internal trader = makeAddr("trader");
    address internal voter = makeAddr("voter");
    bytes32[] internal poolOrgs;
    bytes32[] internal poolLeaves;
    uint256 internal launches;
    /// @dev 0: not probed yet, 1: V0 params layout, 2: V1 (with `minHopPriceX36`).
    uint8 internal urLayout;
    mapping(address => bool) internal standIn;

    struct Shapes {
        uint256 buyExactIn;
        uint256 buyExactOut;
        uint256 sellExactIn;
        uint256 sellExactOut;
    }

    // ------------------------------------------------------------------ setup

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 8453, "Base mainnet fork");

        // 1. Deploy (DeployBase as-is, broadcasting as the real deployer).
        vm.startBroadcast(DEPLOYER);
        (d, l) = deployAll(
            Config({
                owner: DEPLOYER,
                platformTreasury: DEPLOYER,
                siteSwarmRef: bytes32(0),
                noirPkX: PK_X,
                noirPkY: PK_Y,
                noirKeyCustody: DEFAULT_KEY_CUSTODY
            }),
            DEPLOYER
        );
        vm.stopBroadcast();

        // 2. Quote assets (ConfigureBaseQuotes as-is). Its code runs at the owner's address so
        //    every registry and consolidator call has the owner as `msg.sender`.
        vm.etch(DEPLOYER, vm.getDeployedCode("ConfigureBaseQuotes.s.sol:ConfigureBaseQuotes"));
        vm.allowCheatcodes(DEPLOYER); // the script reads its routes file with cheatcodes
        ConfigureBaseQuotes q = ConfigureBaseQuotes(DEPLOYER);
        ConfigureBaseQuotes.Planned[] memory plan = q.load(ROUTES);
        for (uint256 i; i < plan.length; ++i) {
            assertTrue(q.check(plan[i]), plan[i].symbol);
            if (q.isB20(plan[i].asset)) _standIn(plan[i]);
        }
        q.applyAll(
            QuoteRegistry(d.quoteRegistry), FeeConsolidator(payable(d.feeConsolidator)), plan
        );
        vm.etch(DEPLOYER, "");
        assertEq(QuoteRegistry(d.quoteRegistry).quoteAssetCount(), plan.length, "all quotes");

        // 3. Owner: catalogue version, causes, weekly fallback cause.
        vm.startPrank(DEPLOYER);
        poolOrgs.push(WIKI_ORG);
        poolOrgs.push(FRESH_ORG);
        poolLeaves = CatalogPublish.publish(CauseCatalog(d.causeCatalog), poolOrgs);
        address freshAddr =
            IEndaomentOrgFundFactory(ENDAOMENT_FACTORY).computeOrgAddress(FRESH_ORG);
        CauseRegistry(d.causeRegistry).addCause(WIKI_CAUSE, WIKI_ORG, WIKI_ADDR, "ipfs://wiki");
        CauseRegistry(d.causeRegistry)
            .addCause(FRESH_CAUSE, FRESH_ORG, freshAddr, "ipfs://fresh");
        EpochGovernor(d.epochGovernor).setDefaultCause(WIKI_CAUSE);
        vm.stopPrank();

        // Trader: WETH and the AAPLc stand-in, both approved to Permit2 for the Universal Router.
        vm.deal(trader, 100 ether);
        vm.prank(trader);
        IWETH9Rehearsal(WETH).deposit{value: 50 ether}();
        MockERC20(AAPLC).mint(trader, 100e8);
        _approve(WETH);
        _approve(AAPLC);
    }

    /// @dev Replaces the B20 token of `p` with an ERC-20 stand-in (same decimals) and gives the
    ///      pool manager and every route pool that holds it their real balances.
    function _standIn(ConfigureBaseQuotes.Planned memory p) internal {
        if (standIn[p.asset]) return;
        uint8 dec = uint8(_rpcUint(p.asset, abi.encodeWithSelector(bytes4(0x313ce567)), 8));
        address[] memory holders = new address[](1 + p.route.length + p.routeEth.length);
        uint256[] memory bals = new uint256[](holders.length);
        holders[0] = POOL_MANAGER;
        uint256 n = 1;
        for (uint256 i; i < p.route.length + p.routeEth.length; ++i) {
            PoolKey memory k = i < p.route.length ? p.route[i] : p.routeEth[i - p.route.length];
            if (!V3RouteLib.isV3(k)) continue;
            if (Currency.unwrap(k.currency0) != p.asset && Currency.unwrap(k.currency1) != p.asset)
            {
                continue;
            }
            holders[n++] = IUniswapV3Factory(UNISWAP_V3_FACTORY)
                .getPool(Currency.unwrap(k.currency0), Currency.unwrap(k.currency1), k.fee);
        }
        for (uint256 i; i < n; ++i) {
            bals[i] = _rpcUint(p.asset, abi.encodeCall(IERC20.balanceOf, (holders[i])), 0);
        }
        vm.etch(p.asset, address(new MockERC20("B20 stand-in", dec)).code);
        for (uint256 i; i < n; ++i) {
            if (bals[i] != 0 && IERC20(p.asset).balanceOf(holders[i]) == 0) {
                MockERC20(p.asset).mint(holders[i], bals[i]);
            }
        }
        standIn[p.asset] = true;
    }

    /// @dev `eth_call` against the node (which runs B20 tokens natively); `fallback_` if it fails.
    function _rpcUint(address to, bytes memory data, uint256 fallback_)
        internal
        returns (uint256)
    {
        string memory params = string.concat(
            '[{"to":"', vm.toString(to), '","data":"', vm.toString(data), '"},"latest"]'
        );
        try vm.rpc("eth_call", params) returns (bytes memory ret) {
            if (ret.length == 32) return abi.decode(ret, (uint256));
        } catch {}
        return fallback_;
    }

    function _approve(address token) internal {
        vm.startPrank(trader);
        IERC20(token).approve(PERMIT2, type(uint256).max);
        IPermit2Rehearsal(PERMIT2)
            .approve(token, UNIVERSAL_ROUTER, type(uint160).max, type(uint48).max);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ tests

    /// @dev The rollout state every launch below relies on.
    function test_rehearsal_configured() public {
        QuoteRegistry reg = QuoteRegistry(d.quoteRegistry);
        assertTrue(reg.isAllowed(WETH), "WETH");
        assertTrue(reg.isAllowed(AAPLC), "AAPLc");
        assertFalse(reg.isAllowed(USDC), "USDC is settlement");
        assertEq(reg.owner(), DEPLOYER);
        assertEq(CauseCatalog(d.causeCatalog).latestVersion(), 1);
        assertEq(EpochGovernor(d.epochGovernor).defaultCause(), WIKI_CAUSE);
        assertTrue(CauseRegistry(d.causeRegistry).isActive(WIKI_CAUSE));
        assertGt(WIKI_ADDR.code.length, 0, "Wikimedia org deployed on Base");
        assertEq(DEPLOYER.code.length, 0, "deployer is an EOA again");
        NoirVotingScheme s = NoirVotingScheme(d.votingScheme);
        assertEq(s.defaultKeyId(), d.noirKeyId);
        (uint256 x, uint256 y) = s.keys(d.noirKeyId);
        assertEq(x, PK_X);
        assertEq(y, PK_Y);
        emit log_named_address("factory", d.factory);
        emit log_named_address("weekly hook", d.hook);
        emit log_named_address("live hook", l.liveHook);
        emit log_named_address("voting scheme", d.votingScheme);
    }

    function test_rehearsal_weekly_WETH() public {
        _weekly(WETH, 0.5 ether, 0.05 ether, "weekly WETH");
    }

    function test_rehearsal_weekly_AAPLc() public {
        _weekly(AAPLC, 1e8, 5e6, "weekly AAPLc (RWA)");
    }

    function test_rehearsal_live_WETH() public {
        _live(WETH, 0.5 ether, 0.05 ether, "live WETH");
    }

    function test_rehearsal_live_AAPLc() public {
        _live(AAPLC, 1e8, 5e6, "live AAPLc (RWA)");
    }

    // ------------------------------------------------------------------ weekly

    function _weekly(address quote, uint128 buyIn, uint128 sellOut, string memory label)
        internal
    {
        EpochGovernor gov = EpochGovernor(d.epochGovernor);
        FeeVault vault = FeeVault(d.feeVault);
        (address token, PoolKey memory key) = _launch(quote, false);
        _approve(token);

        // Launch epoch: the trader buys; the voter holds half from before the voted epoch.
        uint256 e0 = gov.currentEpoch();
        _swap(key, _quoteIs0(key, quote), true, buyIn, label);
        uint256 half = IERC20(token).balanceOf(trader) / 2;
        assertGt(half, 0, "bought");
        vm.prank(trader);
        IERC20(token).transfer(voter, half);

        // Voted epoch E: collect at its start, so everything earned so far stays in earlier ones.
        uint256 epoch = e0 + 2;
        vm.warp(gov.epochStart(epoch));
        VaradaLpLocker(d.lpLocker).collectFees(token);
        uint256 tracked0 = vault.totalTracked();
        uint256 platform0 = vault.platformAccrued();

        Shapes memory g = _shapes(key, token, quote, buyIn, sellOut, label);
        _logShapes(label, g);

        // Fees of E: LP fees collected inside E, consolidated into USDC, split 10 / 90.
        vm.warp(gov.votingOpensAt(epoch));
        assertEq(gov.currentEpoch(), epoch, "still in E");
        (uint256 a0, uint256 a1) = VaradaLpLocker(d.lpLocker).collectFees(token);
        assertGt(a0 + a1, 0, "LP fees collected");
        FeeConsolidator cons = FeeConsolidator(payable(d.feeConsolidator));
        assertEq(cons.heldFees(token, quote), 0, "quote fees converted, none held");
        emit log_named_uint(string.concat(label, ": token-side fees held"), cons.heldFees(token, token));
        uint256 total = vault.totalTracked() - tracked0;
        assertGt(total, 0, "fees reached the vault as USDC");
        uint256 platformFee = vault.platformAccrued() - platform0;
        uint256 causeFee = vault.causePoolOf(token, epoch);
        assertEq(platformFee + causeFee, total, "split sums to tracked");
        assertApproxEqAbs(platformFee, (total * 1000) / 10_000, 2, "platform share is 10%");
        assertEq(IERC20(USDC).balanceOf(d.feeVault), vault.totalTracked(), "vault holds USDC");
        emit log_named_uint(string.concat(label, ": epoch cause pool (USDC, 6 dp)"), causeFee);

        // The epoch's Noir poll opens with the default key.
        gov.prepareBallot(token, epoch, CatalogPublish.allDraws(poolOrgs, poolLeaves));
        NoirVotingScheme s = NoirVotingScheme(d.votingScheme);
        assertTrue(gov.isOpened(token, epoch), "epoch opened");
        assertEq(gov.epochScheme(token, epoch), d.votingScheme);
        assertTrue(s.isOpen(d.epochGovernor, token, epoch), "Noir poll open");
        assertEq(s.optionCountOf(d.epochGovernor, token, epoch), 2);
        (uint32 keyId,,,,,) = s.tallyCursor(d.epochGovernor, token, epoch);
        assertEq(keyId, s.defaultKeyId(), "poll pinned the default key");
        assertEq(keyId, d.noirKeyId);

        // A ballot (any canonical ciphertext: a Grumpkin point and c < r) is accepted and chained.
        uint64 w = gov.weightOf(token, epoch, voter);
        assertGt(w, 0, "voter has weight");
        bytes memory ballot = abi.encode(PK_X, PK_Y, uint256(1));
        vm.prank(voter);
        s.castBallot(d.epochGovernor, token, epoch, ballot);
        assertEq(s.ballotCount(d.epochGovernor, token, epoch), 1);
        assertTrue(gov.hasVoted(token, epoch, voter));

        // No keeper tallies: the poll closes, stays not final, and after tallyGrace the epoch
        // falls back to the default cause.
        vm.warp(gov.epochStart(epoch + 1));
        gov.closeEpoch(token, epoch);
        assertTrue(s.isClosed(d.epochGovernor, token, epoch));
        assertFalse(gov.closeFailed(token, epoch));
        bytes32[] memory none = new bytes32[](0);
        vm.expectRevert(abi.encodeWithSelector(IEpochGovernor.TallyNotFinal.selector, token, epoch));
        gov.finalizeEpoch(token, epoch, none);
        vm.warp(gov.epochStart(epoch + 1) + gov.tallyGrace());
        vm.expectEmit(true, true, false, true, d.epochGovernor);
        emit IEpochGovernor.TallyTimeoutFallbackApplied(token, epoch, WIKI_CAUSE);
        gov.finalizeEpoch(token, epoch, none);
        assertEq(gov.winningCause(token, epoch), WIKI_CAUSE, "default cause");

        // Settle and distribute into the real Endaoment org on Base, then the platform share.
        uint256 orgBefore = IERC20(USDC).balanceOf(WIKI_ADDR);
        vault.settle(token, epoch);
        assertEq(IERC20(USDC).balanceOf(d.donationDistributor), causeFee, "cause pool moved");
        DonationDistributor(payable(d.donationDistributor)).distribute(token, epoch);
        uint256 donated = IERC20(USDC).balanceOf(WIKI_ADDR) - orgBefore;
        assertGt(donated, 0, "org received USDC");
        assertLe(donated, causeFee);
        emit log_named_uint(string.concat(label, ": donated to Wikimedia (USDC, 6 dp)"), donated);
        uint256 treasuryBefore = IERC20(USDC).balanceOf(DEPLOYER);
        vault.withdrawPlatform();
        assertGe(IERC20(USDC).balanceOf(DEPLOYER) - treasuryBefore, platformFee, "treasury");
    }

    // ------------------------------------------------------------------ live

    function _live(address quote, uint128 buyIn, uint128 sellOut, string memory label) internal {
        (address token, PoolKey memory key) = _launch(quote, true);
        _approve(token);
        VaradaLiveHook hook = VaradaLiveHook(payable(l.liveHook));
        LiveDonationVault vault = LiveDonationVault(l.liveVault);
        (bytes32 active,) = RotationGovernor(l.rotationGovernor).activeCause(token);
        assertEq(active, WIKI_CAUSE, "active cause");

        // Warm-up buy (the trader needs tokens to sell; buckets and slots exist afterwards).
        _swap(key, _quoteIs0(key, quote), true, buyIn, label);
        uint256 orgBefore = IERC20(USDC).balanceOf(WIKI_ADDR);
        uint256 platformBefore = vault.platformAccrued();

        bool q0 = _quoteIs0(key, quote);
        Shapes memory g;
        uint256 converted;
        (g.buyExactIn, converted) = _liveSwap(key, token, q0, true, buyIn, converted, label);
        (g.buyExactOut, converted) = _liveSwap(key, token, q0, false, 100e18, converted, label);
        (g.sellExactIn, converted) = _liveSwap(key, token, !q0, true, 100e18, converted, label);
        (g.sellExactOut, converted) = _liveSwap(key, token, !q0, false, sellOut, converted, label);
        _logShapes(label, g);
        emit log_named_uint(string.concat(label, ": shapes converted in the swap (of 4)"), converted);
        assertGt(converted, 0, "at least one in-swap conversion");

        // Anything held converts by retry and is credited to the cause it was earned for.
        uint256 held = hook.heldRaw(token, WIKI_CAUSE);
        emit log_named_uint(string.concat(label, ": held after the shapes (raw quote)"), held);
        if (held != 0) {
            uint256 out = hook.retryHeld(token, WIKI_CAUSE, held);
            assertGt(out, 0, "retry converted");
            assertEq(hook.heldRaw(token, WIKI_CAUSE), 0);
        }
        uint256 donated = IERC20(USDC).balanceOf(WIKI_ADDR) - orgBefore;
        assertGt(donated, 0, "threshold 0: pushed to the org");
        (uint256 pending,) = vault.pendingOf(token, WIKI_CAUSE);
        assertEq(pending, 0, "nothing pending");
        assertGt(vault.platformAccrued(), platformBefore, "platform share credited");
        assertEq(IERC20(quote).balanceOf(l.liveHook), 0, "hook keeps no quote");
        emit log_named_uint(string.concat(label, ": donated to Wikimedia (USDC, 6 dp)"), donated);
    }

    /// @dev One measured live swap; a fee is either credited to the active cause in the swap
    ///      (`Credited` for WIKI_CAUSE) or held for it.
    function _liveSwap(
        PoolKey memory key,
        address token,
        bool zeroForOne,
        bool exactIn,
        uint128 amount,
        uint256 converted,
        string memory label
    ) internal returns (uint256 gasUsed, uint256) {
        uint256 heldBefore = VaradaLiveHook(payable(l.liveHook)).heldRaw(token, WIKI_CAUSE);
        vm.warp(block.timestamp + 5 minutes);
        vm.recordLogs();
        gasUsed = _swap(key, zeroForOne, exactIn, amount, label);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool credited;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == l.liveVault && logs[i].topics.length == 4
                    && logs[i].topics[0] == ILiveDonationVault.Credited.selector
                    && logs[i].topics[1] == bytes32(uint256(uint160(token)))
                    && logs[i].topics[2] == WIKI_CAUSE
            ) credited = true;
        }
        uint256 heldAfter = VaradaLiveHook(payable(l.liveHook)).heldRaw(token, WIKI_CAUSE);
        assertTrue(credited || heldAfter > heldBefore, "fee converted and credited, or held");
        return (gasUsed, credited ? converted + 1 : converted);
    }

    // ------------------------------------------------------------------ launch and swaps

    function _launch(address quote, bool live) internal returns (address token, PoolKey memory key) {
        ++launches;
        IVaradaFactory.DeployParams memory p = IVaradaFactory.DeployParams({
            name: "Base Rehearsal",
            symbol: "BREH",
            metadataURI: "ipfs://base-rehearsal",
            salt: bytes32(launches),
            baseFeeBps: 300,
            sniperFeeStartBps: 0,
            sniperDecaySeconds: 0,
            startTick: -69_000, // about 0.001 quote per token
            quoteAsset: quote,
            label: string.concat("base-rehearsal-", vm.toString(launches)),
            logoRef: bytes32(0),
            categoryMask: CatalogPublish.CATEGORIES,
            regionMask: CatalogPublish.REGIONS,
            donationAsset: DonationAsset.Usdc
        });
        address creator = makeAddr("creator");
        vm.prank(creator);
        if (live) {
            (token,) = VaradaFactory(d.factory)
                .deployLiveToken(p, IVaradaFactory.LiveParams(WIKI_CAUSE, RotationPeriod.OneDay, 0));
        } else {
            (token,) = VaradaFactory(d.factory).deployToken(p);
        }
        (address c0, address c1) = token < quote ? (token, quote) : (quote, token);
        key = PoolKey(
            Currency.wrap(c0),
            Currency.wrap(c1),
            LPFeeLibrary.DYNAMIC_FEE_FLAG,
            200,
            IHooks(live ? l.liveHook : d.hook)
        );
    }

    function _quoteIs0(PoolKey memory key, address quote) internal pure returns (bool) {
        return Currency.unwrap(key.currency0) == quote;
    }

    /// @dev The four shapes, 5 minutes apart (a new oracle checkpoint each time).
    function _shapes(
        PoolKey memory key,
        address,
        address quote,
        uint128 buyIn,
        uint128 sellOut,
        string memory label
    ) internal returns (Shapes memory g) {
        bool q0 = _quoteIs0(key, quote);
        vm.warp(block.timestamp + 5 minutes);
        g.buyExactIn = _swap(key, q0, true, buyIn, label);
        vm.warp(block.timestamp + 5 minutes);
        g.buyExactOut = _swap(key, q0, false, 100e18, label);
        vm.warp(block.timestamp + 5 minutes);
        g.sellExactIn = _swap(key, !q0, true, 100e18, label);
        vm.warp(block.timestamp + 5 minutes);
        g.sellExactOut = _swap(key, !q0, false, sellOut, label);
    }

    /// @dev One Universal Router `V4_SWAP` (swap single, SETTLE_ALL, TAKE_ALL) by the trader,
    ///      paid through Permit2. Returns the call gas (no 21k intrinsic, no calldata cost), with
    ///      the touched accounts cooled first so storage access is priced as in a fresh tx.
    function _swap(
        PoolKey memory key,
        bool zeroForOne,
        bool exactIn,
        uint128 amount,
        string memory label
    ) internal returns (uint256 used) {
        if (urLayout != 2) {
            (bool ok, bytes memory ret, uint256 g) = _execute(key, zeroForOne, exactIn, amount, 1);
            if (ok) {
                urLayout = 1;
                return g;
            }
            if (urLayout == 1) _bubble(ret, label);
            (bool ok2,, uint256 g2) = _execute(key, zeroForOne, exactIn, amount, 2);
            if (!ok2) _bubble(ret, label);
            urLayout = 2;
            return g2;
        }
        (bool ok3, bytes memory ret3, uint256 g3) = _execute(key, zeroForOne, exactIn, amount, 2);
        if (!ok3) _bubble(ret3, label);
        return g3;
    }

    function _execute(
        PoolKey memory key,
        bool zeroForOne,
        bool exactIn,
        uint128 amount,
        uint8 layout
    ) internal returns (bool ok, bytes memory ret, uint256 used) {
        Currency cin = zeroForOne ? key.currency0 : key.currency1;
        Currency cout = zeroForOne ? key.currency1 : key.currency0;
        bytes[] memory params = new bytes[](3);
        if (exactIn) {
            params[0] = layout == 1
                ? abi.encode(ExactInSingleV0(key, zeroForOne, amount, 0, ""))
                : abi.encode(ExactInSingleV1(key, zeroForOne, amount, 0, 0, ""));
            params[1] = abi.encode(cin, uint256(amount));
            params[2] = abi.encode(cout, uint256(0));
        } else {
            params[0] = layout == 1
                ? abi.encode(ExactOutSingleV0(key, zeroForOne, amount, type(uint128).max, ""))
                : abi.encode(ExactOutSingleV1(key, zeroForOne, amount, type(uint128).max, 0, ""));
            params[1] = abi.encode(cin, uint256(type(uint128).max));
            params[2] = abi.encode(cout, uint256(amount));
        }
        bytes memory actions = abi.encodePacked(
            exactIn ? SWAP_EXACT_IN_SINGLE : SWAP_EXACT_OUT_SINGLE, SETTLE_ALL, TAKE_ALL
        );
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(actions, params);
        bytes memory call = abi.encodeWithSignature(
            "execute(bytes,bytes[],uint256)",
            abi.encodePacked(V4_SWAP),
            inputs,
            block.timestamp + 60
        );
        _cool(key);
        vm.prank(trader);
        uint256 g = gasleft();
        (ok, ret) = UNIVERSAL_ROUTER.call(call);
        used = g - gasleft();
    }

    function _cool(PoolKey memory key) internal {
        address[18] memory as_ = [
            POOL_MANAGER,
            UNIVERSAL_ROUTER,
            PERMIT2,
            address(key.hooks),
            Currency.unwrap(key.currency0),
            Currency.unwrap(key.currency1),
            USDC,
            d.feeConsolidator,
            address(FeeConsolidatorV3(payable(d.feeConsolidator)).executor()),
            d.quoteRegistry,
            d.feeVault,
            d.factory,
            l.liveVault,
            l.rotationGovernor,
            d.causeRegistry,
            WIKI_ADDR,
            WETH_USDC_V3,
            AAPLC_USDC_V3
        ];
        for (uint256 i; i < as_.length; ++i) {
            vm.cool(as_[i]);
        }
    }

    function _bubble(bytes memory ret, string memory label) internal pure {
        if (ret.length == 0) revert(string.concat(label, ": swap reverted without data"));
        assembly ("memory-safe") {
            revert(add(ret, 0x20), mload(ret))
        }
    }

    function _logShapes(string memory label, Shapes memory g) internal {
        // 1: the deployed router takes the v4-launch params (no `minHopPriceX36`); 2: the newer.
        emit log_named_uint(string.concat(label, " router params layout"), urLayout);
        emit log_named_uint(string.concat(label, " gas: buy exact-in"), g.buyExactIn);
        emit log_named_uint(string.concat(label, " gas: buy exact-out (100 tokens)"), g.buyExactOut);
        emit log_named_uint(string.concat(label, " gas: sell exact-in (100 tokens)"), g.sellExactIn);
        emit log_named_uint(string.concat(label, " gas: sell exact-out"), g.sellExactOut);
    }
}
