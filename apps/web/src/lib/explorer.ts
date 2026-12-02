/** Block explorer links for transactions: Etherscan on Ethereum, Basescan on Base, none on a local fork. */
import { explorerTxUrl } from "./app-chain";

/** `https://etherscan.io/tx/<hash>` (Ethereum) or `https://basescan.org/tx/<hash>` (Base); undefined elsewhere. */
export function txUrl(chainId: number, hash: string | undefined): string | undefined {
  return explorerTxUrl(chainId, hash);
}
