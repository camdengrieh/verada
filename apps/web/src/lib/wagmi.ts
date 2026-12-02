import { createConfig } from "wagmi";
import { mainnet } from "wagmi/chains";
import { appChainOf } from "./app-chain";
import type { PrivateRpc } from "./private-rpc";

/**
 * Reads made through wagmi (hooks, receipts, simulations) go through the private RPC,
 * isolated under the connected account. Signing and broadcasting go through the
 * user's wallet and its own RPC, which this app does not control.
 *
 * `chainId` is the app's network (`AppConfig.chainId`): Ethereum (1), Base (8453), or a local fork of
 * Ethereum that keeps anvil's own chain id (31337). wagmi must know that chain, or every write and
 * receipt read for it fails with "Chain not configured". It is the only chain configured, so every
 * write is pinned to it.
 */
export function createWagmiConfig(rpc: PrivateRpc, chainId: number = mainnet.id) {
  const chain = appChainOf(chainId).chain;
  return createConfig({
    chains: [chain],
    // No explicit connectors: wallets are discovered via EIP-6963. Avoids bundling the full connector barrel.
    transports: { [chain.id]: rpc.transport() },
  });
}
