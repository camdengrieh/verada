/**
 * The chain this build of the app runs on, and everything that depends on it: the viem chain, the
 * block explorer, the third-party contracts (USDC, WETH, Uniswap, Endaoment), the swap hubs, the
 * voting scheme kind and the public RPCs. The chain id comes from config (`NEXT_PUBLIC_CHAIN_ID` at
 * build time, `chainId` in config.json at run time); nothing here hard-codes a choice.
 *
 * Supported: Ethereum (1), Base (8453), and a local anvil fork of Ethereum that keeps anvil's own
 * chain id (31337, Ethereum's addresses). A fork of Base keeps 8453 (anvil's default for a fork).
 *
 * Modules without access to the React config (quote tables, USD pricing) read the current chain
 * through {@link appChain}; `Providers` sets it from the loaded config before anything renders.
 */
import type { Address, Chain } from "viem";
import { base, mainnet } from "viem/chains";
import {
  BASE_CHAIN_ID,
  DEFAULT_VOTING_SCHEME,
  ETH,
  ETHEREUM_CHAIN_ID,
  externalAddressesOf,
  getDeployment,
  isSupportedChainId,
  swapEnvironmentOf,
  type ExternalAddresses,
  type RoutingConfig,
  type SwapAsset,
  type VotingSchemeKind,
} from "@varada/sdk";

/** Local anvil fork of Ethereum that keeps anvil's chain id: Ethereum's addresses. */
export const MAINNET_FORK_CHAIN_ID = 31337;

export interface AppChain {
  /** The id wagmi, wallets and every write use. */
  id: number;
  /** The production chain whose contracts and addresses apply (31337 maps to 1). */
  baseId: 1 | 8453;
  /** viem chain object with `id` (a fork keeps the production chain's contracts, e.g. multicall3). */
  chain: Chain;
  /** "Ethereum mainnet" or "Base": what to ask a user to switch their wallet to. */
  name: string;
  /** Block explorer base URL, or undefined (a local fork has none). */
  explorer?: string;
  /** Explorer's display name: "Etherscan", "Basescan". */
  explorerName?: string;
  /** Lower bound of the time between blocks, used to turn a time span into a block span. */
  minBlockTimeSec: number;
  external: ExternalAddresses;
  /** Public RPCs of the chain (no API key), tried in order behind the user's own. */
  publicRpcUrls: readonly string[];
}

/**
 * Public RPCs that answered through the Nym mixnet when tested (Ethereum, 2026-11-05). Some
 * providers refuse anonymizing-network exits, e.g. Cloudflare-fronted ones (HTTP 525 or "Cannot
 * fulfill request"), so keep more than one.
 */
export const ETHEREUM_PUBLIC_RPC_URLS: readonly string[] = [...mainnet.rpcUrls.default.http, "https://ethereum-rpc.publicnode.com"];

/**
 * Keyless public Base RPCs (Base's own endpoint first, then PublicNode and dRPC). Each served
 * `eth_chainId` 0x2105 when checked (2026-11-23). Cloudflare-fronted providers may refuse
 * anonymizing-network exits, which is why there is more than one.
 */
export const BASE_PUBLIC_RPC_URLS: readonly string[] = [...base.rpcUrls.default.http, "https://base-rpc.publicnode.com", "https://base.drpc.org"];

/** Coinbase Wrapped BTC: the same address on Ethereum and Base. */
export const CBBTC: Address = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";

function build(id: number): AppChain {
  if (id === BASE_CHAIN_ID) {
    return {
      id,
      baseId: BASE_CHAIN_ID,
      chain: base,
      name: "Base",
      explorer: "https://basescan.org",
      explorerName: "Basescan",
      minBlockTimeSec: 2,
      external: externalAddressesOf(BASE_CHAIN_ID),
      publicRpcUrls: BASE_PUBLIC_RPC_URLS,
    };
  }
  const external = externalAddressesOf(ETHEREUM_CHAIN_ID);
  if (id === ETHEREUM_CHAIN_ID) {
    return {
      id,
      baseId: ETHEREUM_CHAIN_ID,
      chain: mainnet,
      name: "Ethereum mainnet",
      explorer: "https://etherscan.io",
      explorerName: "Etherscan",
      minBlockTimeSec: 12,
      external,
      publicRpcUrls: ETHEREUM_PUBLIC_RPC_URLS,
    };
  }
  // Anything else is a local fork of Ethereum under its own id (anvil's 31337 by default).
  return {
    id,
    baseId: ETHEREUM_CHAIN_ID,
    chain: { ...mainnet, id, name: "Local mainnet fork" },
    // Wallets show the fork as Ethereum (same addresses); the prompt stays the same as on mainnet.
    name: "Ethereum mainnet",
    minBlockTimeSec: 12,
    external,
    publicRpcUrls: ETHEREUM_PUBLIC_RPC_URLS,
  };
}

const cache = new Map<number, AppChain>();

/** The app chain for `chainId` (unsupported ids are treated as a local Ethereum fork). */
export function appChainOf(chainId: number): AppChain {
  let c = cache.get(chainId);
  if (!c) cache.set(chainId, (c = build(chainId)));
  return c;
}

/** Chain id of the build (`NEXT_PUBLIC_CHAIN_ID`, default 1). Static access so Next inlines it. */
export function buildChainId(): number {
  const n = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? "1");
  return Number.isInteger(n) && n > 0 ? n : 1;
}

let current: number | undefined;
let currentScheme: VotingSchemeKind | undefined;

/** Sets the app chain (and its voting scheme) from the loaded config (Providers, before the app renders). */
export function setAppChainId(chainId: number, votingScheme?: VotingSchemeKind): void {
  current = chainId;
  currentScheme = votingScheme;
}

/** The app's current chain: the loaded config's, else the build's. */
export function appChain(): AppChain {
  return appChainOf(current ?? buildChainId());
}

/** The current chain's private-ballot scheme: the loaded config's, else the chain's record. */
export function appVotingScheme(): VotingSchemeKind {
  return currentScheme ?? votingSchemeFor(appChain().id);
}

/** Third-party contracts of the current app chain. */
export function appExternal(): ExternalAddresses {
  return appChain().external;
}

/**
 * Private-ballot scheme of a chain's governors, from its deployment record (a record with the Noir
 * fields is Noir): Ethereum and its forks use Zama, Base uses Noir. An explicit `override` (config
 * `votingScheme`) wins.
 */
export function votingSchemeFor(chainId: number, override?: VotingSchemeKind): VotingSchemeKind {
  if (override) return override;
  const id = appChainOf(chainId).baseId;
  try {
    return getDeployment(id).votingSchemeKind;
  } catch {
    return isSupportedChainId(id) ? DEFAULT_VOTING_SCHEME[id] : "zama";
  }
}

/** USDC, WETH and the hubs routes may pass through on Base (WETH/USDC and cbBTC are the deep pairs there). */
function baseHubs(e: ExternalAddresses): SwapAsset[] {
  return [
    ETH,
    { address: e.weth, symbol: "WETH", decimals: 18 },
    { address: e.usdc, symbol: "USDC", decimals: 6 },
    { address: CBBTC, symbol: "cbBTC", decimals: 8 },
  ];
}

/**
 * Swap routing for a chain: the SDK defaults (Ethereum) unchanged on Ethereum and its forks; on
 * Base the Base swap environment (PoolManager, V4Quoter, Universal Router, v3/v2 factories) and
 * Base hubs. Callers merge their own options (extra hubs) over this.
 */
export function routingFor(chainId: number): RoutingConfig {
  const c = appChainOf(chainId);
  if (c.baseId === ETHEREUM_CHAIN_ID) return {};
  return { env: swapEnvironmentOf(c.baseId), hubs: baseHubs(c.external) };
}

/** The hubs a pay/receive list starts with on the current chain. */
export function appHubs(defaultHubs: readonly SwapAsset[]): readonly SwapAsset[] {
  return routingFor(appChain().id).hubs ?? defaultHubs;
}

/** USDC of the current chain is a dollar stablecoin wherever the SDK's (Ethereum) list does not know it. */
export function isAppUsdc(address: string): boolean {
  return address.toLowerCase() === appExternal().usdc.toLowerCase();
}

/** `https://<explorer>/tx/<hash>`, or undefined on a chain without one or for a malformed hash. */
export function explorerTxUrl(chainId: number, hash: string | undefined): string | undefined {
  const ex = appChainOf(chainId).explorer;
  if (!ex || !hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return undefined;
  return `${ex}/tx/${hash}`;
}

/** `https://<explorer>/address/<address>`, or undefined on a chain without one. */
export function explorerAddressUrl(chainId: number, address: string): string | undefined {
  const ex = appChainOf(chainId).explorer;
  if (!ex || !/^0x[0-9a-fA-F]{40}$/.test(address)) return undefined;
  return `${ex}/address/${address}`;
}
