// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PoolSwapTest} from "v4-core/test/PoolSwapTest.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";

import {VaradaToken} from "../../src/VaradaToken.sol";
import {RotationPeriod} from "../../src/interfaces/IRotationGovernor.sol";
import {ConsolidatorBase} from "../consolidator/ConsolidatorBase.sol";
import {LiveBase} from "./LiveBase.sol";

/// @dev Gas of the four swap shapes (exact-in / exact-out x buy / sell) through each Varada hook,
///      for the Uniswap routing submission (docs/hooks/UNISWAP_ROUTING_SUBMISSION.md). Same
///      method as LiveGas.t.sol: cold storage (`vm.cool`) to approximate a fresh transaction,
///      call gas from this test contract through the v4 `PoolSwapTest` router (no 21k intrinsic
///      cost, no Universal Router or Permit2 overhead). Values are logged, nothing is written.
///
///      forge test --match-path test/live/SwapShapesGas.t.sol -vv
abstract contract ShapeGas {
    uint160 internal constant MIN_LIMIT = 4_295_128_740; // TickMath.MIN_SQRT_PRICE + 1
    uint160 internal constant MAX_LIMIT =
        1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341; // MAX - 1

    function _params(bool zeroForOne, int256 amountSpecified)
        internal
        pure
        returns (SwapParams memory)
    {
        return SwapParams({
            zeroForOne: zeroForOne,
            amountSpecified: amountSpecified,
            sqrtPriceLimitX96: zeroForOne ? MIN_LIMIT : MAX_LIMIT
        });
    }

    function _settings() internal pure returns (PoolSwapTest.TestSettings memory) {
        return PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false});
    }
}

/// @dev Weekly VaradaHook: no surcharge (after the decay window) and an active surcharge.
contract WeeklySwapShapesGasTest is ConsolidatorBase, ShapeGas {
    function setUp() public {
        _baseSetUp();
    }

    function _cool() internal {
        vm.cool(address(manager));
        vm.cool(address(hook));
        vm.cool(address(cons));
        vm.cool(address(registry));
        vm.cool(address(vault));
        vm.cool(address(quote));
        vm.cool(address(meme));
        vm.cool(address(usdc));
        vm.cool(address(swapRouter));
    }

    function _gas(bool zeroForOne, int256 amountSpecified) internal returns (uint256 used) {
        // A new oracle checkpoint on every measured swap (the worst case of the TWAP write).
        vm.warp(block.timestamp + 10 minutes);
        SwapParams memory p = _params(zeroForOne, amountSpecified);
        PoolSwapTest.TestSettings memory ts = _settings();
        _cool();
        uint256 g = gasleft();
        swapRouter.swap(tokenKey, p, ts, ZERO_BYTES);
        used = g - gasleft();
    }

    function _shapes(string memory label) internal {
        bool quoteIs0 = Currency.unwrap(tokenKey.currency0) == address(quote);
        // Warm-up so the pool and the oracle have state (as on a live pool).
        swapRouter.swap(tokenKey, _params(quoteIs0, -1e18), _settings(), ZERO_BYTES);

        emit log_named_uint(string.concat(label, " buy exact-in (1 quote)"), _gas(quoteIs0, -1e18));
        emit log_named_uint(
            string.concat(label, " buy exact-out (100 tokens)"), _gas(quoteIs0, 100e18)
        );
        emit log_named_uint(
            string.concat(label, " sell exact-in (100 tokens)"), _gas(!quoteIs0, -100e18)
        );
        emit log_named_uint(
            string.concat(label, " sell exact-out (0.05 quote)"), _gas(!quoteIs0, 5e16)
        );
    }

    function test_gas_weeklyShapes_noSurcharge() public {
        _setupPools(0, 0);
        _shapes("weekly, no surcharge,");
    }

    function test_gas_weeklyShapes_surchargeActive() public {
        // 80% start over one day; measured a few hours in, so the surcharge is still non-zero.
        _setupPools(8000, 1 days);
        vm.warp(block.timestamp + 4 hours);
        _shapes("weekly, surcharge active,");
    }
}

/// @dev Live VaradaLiveHook: one-hop quote route, push threshold above the credit (the steady
///      case), and threshold 0 (a push to the cause on every swap).
contract LiveSwapShapesGasTest is LiveBase, ShapeGas {
    uint96 internal constant NO_PUSH = 1_000_000e6;

    function setUp() public {
        _liveSetUp();
    }

    function _cold(address token) internal {
        vm.cool(address(manager));
        vm.cool(address(hook));
        vm.cool(address(cons));
        vm.cool(address(registry));
        vm.cool(address(rgov));
        vm.cool(address(vault));
        vm.cool(address(usdc));
        vm.cool(address(quote));
        vm.cool(address(ondoB));
        vm.cool(address(weth));
        vm.cool(token);
        vm.cool(orgA);
        vm.cool(orgB);
        vm.cool(address(endRegistry));
        vm.cool(address(endFactory));
        vm.cool(address(causes));
        vm.cool(address(swapRouter));
    }

    function _gas(PoolKey memory key, address token, bool zeroForOne, int256 amountSpecified)
        internal
        returns (uint256 used)
    {
        SwapParams memory p = _params(zeroForOne, amountSpecified);
        PoolSwapTest.TestSettings memory ts = _settings();
        _cold(token);
        vm.prank(trader);
        uint256 g = gasleft();
        swapRouter.swap(key, p, ts, ZERO_BYTES);
        used = g - gasleft();
    }

    function _shapes(uint96 threshold, string memory label) internal {
        (VaradaToken t, PoolKey memory k) =
            _launchFull(address(quote), threshold, RotationPeriod.OneHour, 0, 0, CAUSE_A);
        _fundTrader(trader, t);
        address token = address(t);
        bool quoteIs0 = _quoteIs0(k, token);
        // Warm-up so the vault bucket and the held/credit slots exist (steady state).
        _gas(k, token, quoteIs0, -1e18);

        emit log_named_uint(
            string.concat(label, " buy exact-in (1 quote)"), _gas(k, token, quoteIs0, -1e18)
        );
        emit log_named_uint(
            string.concat(label, " buy exact-out (100 tokens)"), _gas(k, token, quoteIs0, 100e18)
        );
        emit log_named_uint(
            string.concat(label, " sell exact-in (100 tokens)"), _gas(k, token, !quoteIs0, -100e18)
        );
        emit log_named_uint(
            string.concat(label, " sell exact-out (0.05 quote)"), _gas(k, token, !quoteIs0, 5e16)
        );
    }

    function test_gas_liveShapes_belowThreshold() public {
        _shapes(NO_PUSH, "live, 1 hop, credit only,");
    }

    function test_gas_liveShapes_pushEverySwap() public {
        _shapes(0, "live, 1 hop, push every swap,");
    }

    /// @dev Smallest gas limit (for the call from this contract into the test router) at which
    ///      each shape succeeds. It is set by `LIVE_GAS_REQUIRED` at `afterSwap`, not by the gas
    ///      the swap uses, and does not depend on state.
    function test_gas_liveShapes_minimumLimit() public {
        (VaradaToken t, PoolKey memory k) =
            _launchFull(address(quote), NO_PUSH, RotationPeriod.OneHour, 0, 0, CAUSE_A);
        _fundTrader(trader, t);
        bool q0 = _quoteIs0(k, address(t));
        _gas(k, address(t), q0, -1e18);
        emit log_named_uint("live min limit, buy exact-in", _minLimit(k, q0, -1e18));
        emit log_named_uint("live min limit, buy exact-out", _minLimit(k, q0, 100e18));
        emit log_named_uint("live min limit, sell exact-in", _minLimit(k, !q0, -100e18));
        emit log_named_uint("live min limit, sell exact-out", _minLimit(k, !q0, 5e16));
    }

    function _minLimit(PoolKey memory k, bool zeroForOne, int256 amountSpecified)
        internal
        returns (uint256 hi)
    {
        bytes memory call = abi.encodeCall(
            PoolSwapTest.swap, (k, _params(zeroForOne, amountSpecified), _settings(), ZERO_BYTES)
        );
        uint256 lo = 200_000;
        hi = 3_000_000;
        uint256 snap = vm.snapshotState();
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            vm.prank(trader);
            (bool ok,) = address(swapRouter).call{gas: mid}(call);
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
    }
}
