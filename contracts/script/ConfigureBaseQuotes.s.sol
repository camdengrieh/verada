// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Script, console2} from "forge-std/Script.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";

import {FeeConsolidator} from "../src/FeeConsolidator.sol";
import {QuoteRegistry} from "../src/QuoteRegistry.sol";
import {DonationAsset} from "../src/interfaces/IDonationAsset.sol";
import {IQuoteRegistry} from "../src/interfaces/IQuoteRegistry.sol";
import {IUniswapV3Factory} from "../src/interfaces/external/IUniswapV3.sol";
import {V3RouteLib} from "../src/libraries/V3RouteLib.sol";

interface IV3PoolLiquidity {
    function liquidity() external view returns (uint128);
}

/// @title ConfigureBaseQuotes
/// @notice Owner-run, Base mainnet (8453) only: registers the quote assets of
///         `script/config/base-routes.json` in the `QuoteRegistry`, each with its route to USDC
///         (and, when given, its route into WETH for ETH-donation tokens), then seeds the
///         `FeeConsolidator` price reference of every route pool that has none. Same steps as the
///         mainnet `AddQuoteAssets` / `ConfigureRoutes`, with v3 hops (tick spacing 0) allowed.
/// @dev   Dry run unless forge is given `--broadcast`:
///          forge script script/ConfigureBaseQuotes.s.sol --rpc-url $BASE_RPC_URL \
///            --account varada-owner                       # dry run
///          ... --broadcast --slow                         # apply
///        Environment (all optional):
///          QUOTE_REGISTRY, FEE_CONSOLIDATOR  override the addresses in `<DEPLOYMENTS_DIR>/8453.json`
///          DEPLOYMENTS_DIR                   default "deployments"
///          ROUTES_FILE                       default "script/config/base-routes.json"
///          ASSETS                            e.g. "WETH,cbBTC": only these symbols
///        The signer must own (or be the pending owner of; it then accepts) both contracts.
///        Re-running is safe: registered assets and routes and seeded references are skipped.
///
///        B20 tokens (the Coinbase tokenized stocks: account code is the single byte 0xef, the
///        node implements the token) cannot run in forge's EVM, and `addQuoteAssetWithRoute` reads
///        the asset's `decimals()`. For them the script seeds the route references (pool reads
///        only) and prints the registry calldata for `cast send`, which the node executes natively.
///        Every hop of every asset is re-checked live (pool exists, has in-range liquidity) and an
///        asset that fails is skipped and reported.
contract ConfigureBaseQuotes is Script {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    uint256 internal constant BASE_CHAIN_ID = 8453;
    address internal constant POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address internal constant V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant WETH = 0x4200000000000000000000000000000000000006;

    struct Planned {
        string symbol;
        address asset;
        IQuoteRegistry.Kind kind;
        PoolKey[] route;
        PoolKey[] routeEth;
    }

    error WrongChain(uint256 chainId);
    error NotOwner(address target, address sender);
    error WrongRegistry(address settlementAsset, address weth);

    // ------------------------------------------------------------------ run

    function run() external {
        if (block.chainid != BASE_CHAIN_ID) revert WrongChain(block.chainid);
        (QuoteRegistry registry, FeeConsolidator cons) = targets();
        if (registry.settlementAsset() != USDC || registry.weth() != WETH) {
            revert WrongRegistry(registry.settlementAsset(), registry.weth());
        }
        Planned[] memory all =
            load(vm.envOr("ROUTES_FILE", string("script/config/base-routes.json")));
        string[] memory only = vm.envOr("ASSETS", ",", new string[](0));
        console2.log("quote registry", address(registry));
        console2.log("fee consolidator", address(cons));

        vm.startBroadcast();
        (, address sender,) = vm.readCallers();
        _own(address(registry), sender);
        _own(address(cons), sender);

        for (uint256 i; i < all.length; ++i) {
            Planned memory p = all[i];
            if (!_wanted(p.symbol, only) || !check(p)) continue;
            if (isB20(p.asset)) {
                _seed(cons, p.route);
                _seed(cons, p.routeEth);
                _printB20(registry, p);
            } else {
                applyOne(registry, cons, p);
            }
        }
        vm.stopBroadcast();
    }

    /// @notice Registers `p` (asset, route, Eth route) where missing and seeds every route pool
    ///         that has no reference. The caller must own both contracts (broadcast or prank).
    function applyOne(QuoteRegistry registry, FeeConsolidator cons, Planned memory p) public {
        if (registry.getQuoteAsset(p.asset).decimals == 0) {
            registry.addQuoteAssetWithRoute(p.asset, p.kind, p.route);
            console2.log("added", p.symbol, p.route.length);
        } else {
            console2.log("already registered, route left as is", p.symbol);
        }
        if (p.routeEth.length != 0 && !registry.hasRouteTo(p.asset, DonationAsset.Eth)) {
            registry.setRouteTo(p.asset, DonationAsset.Eth, p.routeEth);
            console2.log("  eth route", p.routeEth.length);
        }
        _seed(cons, p.route);
        _seed(cons, p.routeEth);
    }

    /// @notice Applies every planned asset (tests; `run` adds the live checks and the B20 split).
    function applyAll(QuoteRegistry registry, FeeConsolidator cons, Planned[] memory all) external {
        for (uint256 i; i < all.length; ++i) {
            applyOne(registry, cons, all[i]);
        }
    }

    // ------------------------------------------------------------------ checks

    /// @notice Read-only preflight: the asset has code and every hop is a live pool with in-range
    ///         liquidity. Logs the reason when it fails.
    function check(Planned memory p) public view returns (bool) {
        if (p.asset.code.length == 0) {
            console2.log("skip (no code at asset)", p.symbol);
            return false;
        }
        return _hopsLive(p.symbol, p.route) && _hopsLive(p.symbol, p.routeEth);
    }

    /// @notice Whether `token` is a B20 native token (account code is exactly `0xef`).
    function isB20(address token) public view returns (bool) {
        bytes memory c = token.code;
        return c.length == 1 && c[0] == 0xef;
    }

    function _hopsLive(string memory symbol, PoolKey[] memory route) internal view returns (bool) {
        for (uint256 i; i < route.length; ++i) {
            PoolKey memory k = route[i];
            if (address(k.hooks) != address(0)) {
                console2.log("skip (hooked hop)", symbol, i);
                return false;
            }
            if (V3RouteLib.isV3(k)) {
                if (!V3RouteLib.isValidV3(k)) {
                    console2.log("skip (malformed v3 hop)", symbol, i);
                    return false;
                }
                address pool = IUniswapV3Factory(V3_FACTORY)
                    .getPool(Currency.unwrap(k.currency0), Currency.unwrap(k.currency1), k.fee);
                if (pool == address(0) || IV3PoolLiquidity(pool).liquidity() == 0) {
                    console2.log("skip (v3 hop missing or empty)", symbol, i);
                    return false;
                }
            } else {
                PoolId id = k.toId();
                (uint160 sqrtPriceX96,,,) = IPoolManager(POOL_MANAGER).getSlot0(id);
                if (sqrtPriceX96 == 0 || IPoolManager(POOL_MANAGER).getLiquidity(id) == 0) {
                    console2.log("skip (v4 hop missing or empty)", symbol, i);
                    return false;
                }
            }
        }
        return true;
    }

    // ------------------------------------------------------------------ steps

    function _own(address target, address sender) internal {
        if (Ownable2Step(target).owner() == sender) return;
        if (Ownable2Step(target).pendingOwner() != sender) revert NotOwner(target, sender);
        Ownable2Step(target).acceptOwnership();
    }

    /// @dev Seeds the hops of `route` that have no reference yet (each pool once).
    function _seed(FeeConsolidator cons, PoolKey[] memory route) internal {
        PoolKey[] memory todo = new PoolKey[](route.length);
        uint256 n;
        for (uint256 i; i < route.length; ++i) {
            (,, bool set,,) = cons.references(route[i].toId());
            if (set) continue;
            bool dup;
            for (uint256 j; j < n; ++j) {
                if (PoolId.unwrap(todo[j].toId()) == PoolId.unwrap(route[i].toId())) dup = true;
            }
            if (!dup) todo[n++] = route[i];
        }
        if (n == 0) return;
        PoolKey[] memory keys = new PoolKey[](n);
        for (uint256 i; i < n; ++i) {
            keys[i] = todo[i];
        }
        cons.seedReferences(keys);
        console2.log("  seeded references", n);
    }

    function _printB20(QuoteRegistry registry, Planned memory p) internal view {
        console2.log("B20 asset (forge cannot execute it), send with cast:", p.symbol, p.asset);
        if (registry.getQuoteAsset(p.asset).decimals == 0) {
            console2.log("  cast send <registry> <calldata> --account <owner>: addQuoteAssetWithRoute");
            console2.logBytes(
                abi.encodeCall(QuoteRegistry.addQuoteAssetWithRoute, (p.asset, p.kind, p.route))
            );
        } else {
            console2.log("  already registered");
        }
        if (p.routeEth.length != 0 && !registry.hasRouteTo(p.asset, DonationAsset.Eth)) {
            console2.log("  then: setRouteTo(asset, Eth, routeEth)");
            console2.logBytes(
                abi.encodeCall(QuoteRegistry.setRouteTo, (p.asset, DonationAsset.Eth, p.routeEth))
            );
        }
    }

    // ------------------------------------------------------------------ inputs

    /// @notice The registry and consolidator: env overrides, else `<DEPLOYMENTS_DIR>/8453.json`.
    function targets() public view returns (QuoteRegistry registry, FeeConsolidator cons) {
        address q = vm.envOr("QUOTE_REGISTRY", address(0));
        address c = vm.envOr("FEE_CONSOLIDATOR", address(0));
        if (q == address(0) || c == address(0)) {
            string memory dir = vm.envOr("DEPLOYMENTS_DIR", string("deployments"));
            string memory json = vm.readFile(string.concat(dir, "/8453.json"));
            if (q == address(0)) q = vm.parseJsonAddress(json, ".quoteRegistry");
            if (c == address(0)) c = vm.parseJsonAddress(json, ".feeConsolidator");
        }
        registry = QuoteRegistry(q);
        cons = FeeConsolidator(payable(c));
    }

    /// @notice Parses a routes file (`assets[].{symbol, asset, kind, route, routeEth?}`; hops are
    ///         `{currency0, currency1, fee, tickSpacing, hooks}`, tick spacing 0 for a v3 pool).
    function load(string memory file) public view returns (Planned[] memory all) {
        string memory json = vm.readFile(file);
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".assets[", vm.toString(n), "]"))) {
            ++n;
        }
        all = new Planned[](n);
        for (uint256 i; i < n; ++i) {
            string memory p = string.concat(".assets[", vm.toString(i), "]");
            all[i].symbol = vm.parseJsonString(json, string.concat(p, ".symbol"));
            all[i].asset = vm.parseJsonAddress(json, string.concat(p, ".asset"));
            // forge-lint: disable-next-line(unsafe-typecast)
            all[i].kind = IQuoteRegistry.Kind(uint8(vm.parseJsonUint(json, string.concat(p, ".kind"))));
            all[i].route = _route(json, string.concat(p, ".route"));
            if (vm.keyExistsJson(json, string.concat(p, ".routeEth"))) {
                all[i].routeEth = _route(json, string.concat(p, ".routeEth"));
            }
        }
    }

    function _route(string memory json, string memory p) internal view returns (PoolKey[] memory r) {
        uint256 hops;
        while (vm.keyExistsJson(json, string.concat(p, "[", vm.toString(hops), "]"))) {
            ++hops;
        }
        r = new PoolKey[](hops);
        for (uint256 h; h < hops; ++h) {
            string memory k = string.concat(p, "[", vm.toString(h), "]");
            r[h] = PoolKey({
                currency0: Currency.wrap(vm.parseJsonAddress(json, string.concat(k, ".currency0"))),
                currency1: Currency.wrap(vm.parseJsonAddress(json, string.concat(k, ".currency1"))),
                // forge-lint: disable-next-line(unsafe-typecast)
                fee: uint24(vm.parseJsonUint(json, string.concat(k, ".fee"))),
                // forge-lint: disable-next-line(unsafe-typecast)
                tickSpacing: int24(vm.parseJsonInt(json, string.concat(k, ".tickSpacing"))),
                hooks: IHooks(vm.parseJsonAddress(json, string.concat(k, ".hooks")))
            });
        }
    }

    function _wanted(string memory symbol, string[] memory only) internal pure returns (bool) {
        if (only.length == 0) return true;
        for (uint256 i; i < only.length; ++i) {
            if (keccak256(bytes(only[i])) == keccak256(bytes(symbol))) return true;
        }
        return false;
    }
}
