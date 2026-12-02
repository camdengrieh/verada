// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {FullMath} from "v4-core/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";

import {ConfigureBaseQuotes} from "../../script/ConfigureBaseQuotes.s.sol";
import {FeeConsolidator, IConsolidatorRegistry} from "../../src/FeeConsolidator.sol";
import {FeeConsolidatorV3} from "../../src/FeeConsolidatorV3.sol";
import {FeeVault} from "../../src/FeeVault.sol";
import {QuoteRegistry} from "../../src/QuoteRegistry.sol";
import {DonationAsset} from "../../src/interfaces/IDonationAsset.sol";
import {IEpochGovernor} from "../../src/interfaces/IEpochGovernor.sol";
import {IFeeVault} from "../../src/interfaces/IFeeVault.sol";
import {IQuoteRegistry} from "../../src/interfaces/IQuoteRegistry.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../../src/interfaces/external/IUniswapV3.sol";
import {V3RouteLib} from "../../src/libraries/V3RouteLib.sol";
import {MockDistributor, MockERC20, MockGovernor} from "../consolidator/ConsolidatorMocks.sol";

interface IWETH9 {
    function deposit() external payable;
}

/// @notice Base mainnet fork: a fresh `QuoteRegistry` + `FeeConsolidatorV3` (minimal wiring, as in
///         `ConsolidatorV3Fork`) configured by `ConfigureBaseQuotes` from
///         `script/config/base-routes.json`, then a real conversion of every included asset into
///         USDC (and into WETH for the Eth routes) through the live Base pools, inside the
///         consolidator's price guards (reference tick, 3% slippage plus hop fees, full fill).
///         Skipped when BASE_RPC_URL is unset.
/// @dev The Coinbase stock tokens are B20 native tokens (code `0xef`) that Foundry's EVM cannot
///      execute; each is replaced by an ERC-20 stand-in (8 decimals) etched at its address. The
///      pools, their prices and liquidity are the real ones, so the route, the guards and the
///      pool math are rehearsed; the token's own transfer logic is not (it was checked on the
///      node with eth_call: transfers to arbitrary contracts succeed).
contract BaseQuotesForkTest is Test {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPoolManager internal constant PM = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    IUniswapV3Factory internal constant V3F =
        IUniswapV3Factory(0x33128a8fC17869897dcE68Ed026d694621f6FDfD);
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;
    address internal constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    string internal constant ROUTES = "script/config/base-routes.json";

    ConfigureBaseQuotes internal script;
    QuoteRegistry internal registry;
    FeeVault internal vault;
    FeeConsolidatorV3 internal cons;
    address internal locker = makeAddr("locker");
    mapping(address => bool) internal wasB20;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 8453, "Base mainnet fork");

        script = new ConfigureBaseQuotes();
        ConfigureBaseQuotes.Planned[] memory plan = script.load(ROUTES);
        for (uint256 i; i < plan.length; ++i) {
            // Every hop is a live, hookless pool with in-range liquidity right now.
            assertTrue(script.check(plan[i]), plan[i].symbol);
            if (script.isB20(plan[i].asset)) {
                wasB20[plan[i].asset] = true;
                vm.etch(plan[i].asset, address(new MockERC20("B20 stand-in", 8)).code);
            }
        }

        _deploy();

        // The script contract stands in for the owner, as the keystore signer would be.
        registry.transferOwnership(address(script));
        cons.transferOwnership(address(script));
        vm.prank(address(script));
        registry.acceptOwnership();
        vm.prank(address(script));
        cons.acceptOwnership();

        script.applyAll(registry, FeeConsolidator(payable(address(cons))), plan);
    }

    /// @dev Fresh registry, vault and v3-capable consolidator (same constructor arguments as the
    ///      deploy: 3% slippage, 1500-tick deviation, the Base v3 factory).
    function _deploy() internal {
        registry = new QuoteRegistry(address(this), USDC, WETH);
        vault = new FeeVault(
            address(this),
            address(this),
            makeAddr("treasury"),
            IEpochGovernor(address(new MockGovernor())),
            address(new MockDistributor()),
            USDC
        );
        cons = new FeeConsolidatorV3(
            address(this),
            PM,
            IConsolidatorRegistry(address(registry)),
            IFeeVault(address(vault)),
            WETH,
            300,
            1500,
            V3F
        );
        vault.setConsolidator(address(cons));
        // This test contract plays the hook (it registers pools) and the factory (it registers
        // tokens with the vault); the locker is the fee source.
        cons.setHook(address(this));
        cons.setSource(locker, true);
    }

    // ------------------------------------------------------------------ configuration

    /// @dev `run()` itself, on an untouched fork (real B20 tokens, no stand-ins), with the owner
    ///      as the broadcaster and the two-step handover pending: it accepts ownership, registers
    ///      the EVM tokens, seeds the B20 route pools and leaves the B20 registrations to cast
    ///      (forge cannot execute them, so it must not try).
    function test_fork_runOnLiveTokens() public {
        vm.createSelectFork(vm.envString("BASE_RPC_URL"));
        _deploy();
        registry.transferOwnership(DEFAULT_SENDER);
        cons.transferOwnership(DEFAULT_SENDER);
        vm.setEnv("QUOTE_REGISTRY", vm.toString(address(registry)));
        vm.setEnv("FEE_CONSOLIDATOR", vm.toString(address(cons)));

        ConfigureBaseQuotes s = new ConfigureBaseQuotes();
        s.run();

        assertEq(registry.owner(), DEFAULT_SENDER);
        assertEq(cons.owner(), DEFAULT_SENDER);
        ConfigureBaseQuotes.Planned[] memory plan = s.load(ROUTES);
        uint256 evm;
        for (uint256 i; i < plan.length; ++i) {
            ConfigureBaseQuotes.Planned memory p = plan[i];
            bool b20 = s.isB20(p.asset);
            if (!b20) ++evm;
            assertEq(registry.isAllowed(p.asset), !b20, p.symbol);
            _assertSeeded(p.route, p.symbol);
            _assertSeeded(p.routeEth, p.symbol);
        }
        assertEq(evm, 2, "WETH and cbBTC");
        assertEq(registry.quoteAssetCount(), evm);
    }

    function test_fork_everyAssetRegisteredWithSeededRoutes() public view {
        ConfigureBaseQuotes.Planned[] memory plan = script.load(ROUTES);
        assertEq(registry.quoteAssetCount(), plan.length);
        for (uint256 i; i < plan.length; ++i) {
            ConfigureBaseQuotes.Planned memory p = plan[i];
            assertTrue(registry.isAllowed(p.asset), p.symbol);
            assertEq(registry.routeLength(p.asset), p.route.length, p.symbol);
            assertTrue(registry.hasRouteTo(p.asset, DonationAsset.Usdc), p.symbol);
            assertEq(
                registry.hasRouteTo(p.asset, DonationAsset.Eth),
                p.asset == WETH || p.routeEth.length != 0,
                p.symbol
            );
            _assertSeeded(p.route, p.symbol);
            _assertSeeded(p.routeEth, p.symbol);
            // Kind 1 (the RWA label) exactly for the stock tokens, which are the B20 tokens.
            assertEq(p.kind == IQuoteRegistry.Kind.Ondo, wasB20[p.asset], p.symbol);
        }
        assertEq(registry.getQuoteAsset(WETH).decimals, 18);
        assertEq(registry.getQuoteAsset(CBBTC).decimals, 8);
        // USDC is the settlement asset, never a quote asset.
        assertFalse(registry.isAllowed(USDC));
    }

    function test_fork_rerunIsNoop() public {
        ConfigureBaseQuotes.Planned[] memory plan = script.load(ROUTES);
        uint256 count = registry.quoteAssetCount();
        (int24 tick,,,,) = cons.references(plan[0].route[0].toId());
        script.applyAll(registry, FeeConsolidator(payable(address(cons))), plan);
        assertEq(registry.quoteAssetCount(), count);
        (int24 tickAfter,,,,) = cons.references(plan[0].route[0].toId());
        assertEq(tickAfter, tick, "references are not re-seeded");
    }

    function test_fork_runRefusesOtherChains() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(ConfigureBaseQuotes.WrongChain.selector, 1));
        script.run();
    }

    // ------------------------------------------------------------------ conversions to USDC

    function test_fork_toUsdc_WETH() public {
        _convert("WETH", 0.25 ether, DonationAsset.Usdc, 100);
        _convert("WETH", 5 ether, DonationAsset.Usdc, 100);
    }

    function test_fork_toUsdc_cbBTC() public {
        _convert("cbBTC", 0.0075e8, DonationAsset.Usdc, 100);
        _convert("cbBTC", 0.15e8, DonationAsset.Usdc, 100);
    }

    function test_fork_toUsdc_NVDAc() public {
        _convert("NVDAc", 3e8, DonationAsset.Usdc, 150);
    }

    function test_fork_toUsdc_AAPLc() public {
        _convert("AAPLc", 1.4e8, DonationAsset.Usdc, 150);
    }

    function test_fork_toUsdc_MSTRc() public {
        _convert("MSTRc", 4.7e8, DonationAsset.Usdc, 150);
    }

    function test_fork_toUsdc_GOOGLc() public {
        _convert("GOOGLc", 1.7e8, DonationAsset.Usdc, 150);
    }

    // ------------------------------------------------------------------ conversions to WETH

    function test_fork_toWeth_cbBTC() public {
        _convert("cbBTC", 0.0075e8, DonationAsset.Eth, 100);
    }

    function test_fork_toWeth_NVDAc() public {
        _convert("NVDAc", 3e8, DonationAsset.Eth, 150);
    }

    function test_fork_toWeth_AAPLc() public {
        _convert("AAPLc", 1.4e8, DonationAsset.Eth, 150);
    }

    function test_fork_toWeth_MSTRc() public {
        _convert("MSTRc", 4.7e8, DonationAsset.Eth, 150);
    }

    function test_fork_toWeth_GOOGLc() public {
        _convert("GOOGLc", 1.7e8, DonationAsset.Eth, 150);
    }

    /// @dev The distributor's path: an ETH cause pool (WETH) pushed to Endaoment as USDC follows
    ///      the registry's WETH route (a v3 hop on Base).
    function test_fork_donationConversion_WETH() public {
        uint256 amount = 0.25 ether;
        _give(WETH, locker, amount);
        address to = makeAddr("endaoment");
        uint256 spot = _spotValue(WETH, registry.routeOf(WETH), amount);
        vm.startPrank(locker);
        IERC20(WETH).approve(address(cons), amount);
        uint256 out = cons.convertDonation(amount, to);
        vm.stopPrank();
        assertEq(IERC20(USDC).balanceOf(to), out);
        assertLe(out, spot);
        assertGe(out, (spot * (10_000 - 5 - 100)) / 10_000);
    }

    // ------------------------------------------------------------------ helpers

    /// @dev Launches a stand-in token quoted in `symbol`, delivers `amount` of the quote asset as
    ///      fees and checks it converted (nothing held) to at least the pool-spot value minus the
    ///      hop fees and `impactBps`, and never more than spot.
    function _convert(string memory symbol, uint256 amount, DonationAsset da, uint256 impactBps)
        internal
    {
        ConfigureBaseQuotes.Planned memory p = _find(symbol);
        PoolKey[] memory route = da == DonationAsset.Usdc ? p.route : p.routeEth;
        address target = da == DonationAsset.Usdc ? USDC : WETH;

        MockERC20 meme = new MockERC20("MEME", 18);
        vault.registerToken(address(meme), da);
        (address a, address b) =
            address(meme) < p.asset ? (address(meme), p.asset) : (p.asset, address(meme));
        cons.registerPool(
            address(meme), PoolKey(Currency.wrap(a), Currency.wrap(b), 0x800000, 200, IHooks(address(0)))
        );

        uint256 spot = _spotValue(p.asset, route, amount);
        uint256 feeBps;
        for (uint256 i; i < route.length; ++i) {
            feeBps += (uint256(route[i].fee) + 99) / 100;
        }
        uint256 before = IERC20(target).balanceOf(address(vault));
        _give(p.asset, address(cons), amount);
        vm.prank(locker);
        cons.consolidate(address(meme), p.asset, amount);
        uint256 got = IERC20(target).balanceOf(address(vault)) - before;

        emit log_named_string("asset", symbol);
        emit log_named_uint("hops", route.length);
        emit log_named_uint("amount in (raw)", amount);
        emit log_named_uint("spot value (raw target)", spot);
        emit log_named_uint("received (raw target)", got);
        assertEq(cons.heldFees(address(meme), p.asset), 0, "converted, not held");
        assertEq(IERC20(p.asset).balanceOf(address(cons)), 0, "no quote left");
        assertEq(IERC20(target).balanceOf(address(cons)), 0, "no target left");
        assertGt(got, 0, "received");
        assertLe(got, spot, "never above spot");
        assertGe(got, (spot * (10_000 - feeBps - impactBps)) / 10_000, "within fees + impact");
    }

    function _find(string memory symbol)
        internal
        view
        returns (ConfigureBaseQuotes.Planned memory)
    {
        ConfigureBaseQuotes.Planned[] memory plan = script.load(ROUTES);
        for (uint256 i; i < plan.length; ++i) {
            if (keccak256(bytes(plan[i].symbol)) == keccak256(bytes(symbol))) return plan[i];
        }
        revert("symbol not in routes file");
    }

    function _give(address token, address to, uint256 amount) internal {
        if (wasB20[token]) {
            MockERC20(token).mint(to, amount);
        } else if (token == WETH) {
            vm.deal(address(this), amount);
            IWETH9(WETH).deposit{value: amount}();
            IERC20(WETH).transfer(to, amount);
        } else {
            // A real transfer out of the pool manager's balance.
            vm.prank(address(PM));
            IERC20(token).transfer(to, amount);
        }
    }

    /// @dev Value of `amount` of `asset` along `route` at each pool's spot price, fee free.
    function _spotValue(address asset, PoolKey[] memory route, uint256 amount)
        internal
        view
        returns (uint256)
    {
        address cur = asset;
        for (uint256 i; i < route.length; ++i) {
            PoolKey memory k = route[i];
            uint160 sqrtP;
            if (V3RouteLib.isV3(k)) {
                address pool = V3F.getPool(
                    Currency.unwrap(k.currency0), Currency.unwrap(k.currency1), k.fee
                );
                (sqrtP,,,,,,) = IUniswapV3Pool(pool).slot0();
            } else {
                (sqrtP,,,) = PM.getSlot0(k.toId());
            }
            bool zeroForOne = cur == Currency.unwrap(k.currency0);
            amount = zeroForOne
                ? FullMath.mulDiv(FullMath.mulDiv(amount, sqrtP, 1 << 96), sqrtP, 1 << 96)
                : FullMath.mulDiv(FullMath.mulDiv(amount, 1 << 96, sqrtP), 1 << 96, sqrtP);
            cur = Currency.unwrap(zeroForOne ? k.currency1 : k.currency0);
        }
        return amount;
    }

    function _assertSeeded(PoolKey[] memory route, string memory symbol) internal view {
        for (uint256 i; i < route.length; ++i) {
            (,, bool set,,) = cons.references(route[i].toId());
            assertTrue(set, symbol);
        }
    }

    receive() external payable {}
}
