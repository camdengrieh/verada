import type { Chain } from "viem";
import { base, mainnet } from "viem/chains";

/**
 * Default chain: Ethereum mainnet. The unparameterised exports (`CHAIN_ID`, `chain`,
 * `EXTERNAL_ADDRESSES`, ...) keep describing chain 1 so existing callers are unchanged; pick
 * another chain explicitly with `getChainConfig(chainId)` (see `addresses.ts`).
 */
export const CHAIN_ID = 1 as const;
export const chain: Chain = mainnet;
export type VaradaChainId = typeof CHAIN_ID;

export const ETHEREUM_CHAIN_ID = 1 as const;
export const BASE_CHAIN_ID = 8453 as const;

/** Production chains Varada is deployed on. */
export const SUPPORTED_CHAIN_IDS = [ETHEREUM_CHAIN_ID, BASE_CHAIN_ID] as const;
export type SupportedChainId = (typeof SUPPORTED_CHAIN_IDS)[number];

/** viem chain object per supported chain. */
export const CHAINS: Readonly<Record<SupportedChainId, Chain>> = {
  [ETHEREUM_CHAIN_ID]: mainnet,
  [BASE_CHAIN_ID]: base,
};

/**
 * Private-ballot scheme a deployment's governors use: `zama` (ZamaVotingScheme, FHE with the Zama
 * relayer) or `noir` (NoirVotingScheme, ballots encrypted to a decryptor key and a Noir tally
 * proof). The deployment record decides (`votingSchemeOf`); this is the default per chain.
 */
export type VotingSchemeKind = "zama" | "noir";

export const DEFAULT_VOTING_SCHEME: Readonly<Record<SupportedChainId, VotingSchemeKind>> = {
  [ETHEREUM_CHAIN_ID]: "zama",
  [BASE_CHAIN_ID]: "noir",
};

export function isSupportedChainId(id: unknown): id is SupportedChainId {
  return typeof id === "number" && (SUPPORTED_CHAIN_IDS as readonly number[]).includes(id);
}

/** Narrows a chain id, throwing on an unsupported one. */
export function assertSupportedChainId(id: unknown): SupportedChainId {
  if (!isSupportedChainId(id)) {
    throw new Error(`unsupported chain id ${String(id)} (supported: ${SUPPORTED_CHAIN_IDS.join(", ")})`);
  }
  return id;
}

export function chainById(id: number): Chain {
  return CHAINS[assertSupportedChainId(id)];
}
