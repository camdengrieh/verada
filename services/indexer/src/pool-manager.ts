import { externalAddressesOf } from "@varada/sdk";
import { parseAbi, toEventSelector } from "viem";
import { chainIdOf } from "./env";

/** Uniswap v4 singleton of the indexed chain (`CHAIN_ID`); every Varada pool lives in it. */
export const POOL_MANAGER = externalAddressesOf(chainIdOf(process.env)).poolManager;

/** `IPoolManager.Swap`. Amounts are the swapper's deltas: positive is paid out to the swapper. */
export const PoolManagerSwapAbi = parseAbi([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
]);
export const SWAP_TOPIC = toEventSelector(PoolManagerSwapAbi[0]);

/** `IPoolManager.Initialize`: the pool's starting price, emitted in the launch transaction. */
export const PoolManagerInitializeAbi = parseAbi([
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
]);
export const INITIALIZE_TOPIC = toEventSelector(PoolManagerInitializeAbi[0]);
