import type { Address } from "viem";
import { isAddress, zeroAddress } from "viem";
import {
  BASE_CHAIN_ID,
  DEFAULT_VOTING_SCHEME,
  ETHEREUM_CHAIN_ID,
  getDeployment,
  isSupportedChainId,
  SUPPORTED_CHAIN_IDS,
  type SupportedChainId,
  type VaradaDeployment,
  type VotingSchemeKind,
} from "@varada/sdk";

export const MAINNET_CHAIN_ID = ETHEREUM_CHAIN_ID;

/** Ponder chain name per chain id (the key of `chains` in ponder.config.ts and of `/status`). */
export const CHAIN_NAMES = { [ETHEREUM_CHAIN_ID]: "mainnet", [BASE_CHAIN_ID]: "base" } as const satisfies Record<SupportedChainId, string>;
export type IndexerChainName = (typeof CHAIN_NAMES)[SupportedChainId];

/** Block explorer per chain, for the `/api/chain` answer. */
export const EXPLORERS: Readonly<Record<SupportedChainId, string>> = {
  [ETHEREUM_CHAIN_ID]: "https://etherscan.io",
  [BASE_CHAIN_ID]: "https://basescan.org",
};

/** Legacy single-variable RPC names, read when `PONDER_RPC_URL_<id>` is unset. */
const RPC_FALLBACK: Readonly<Record<SupportedChainId, string>> = {
  [ETHEREUM_CHAIN_ID]: "ETH_RPC_URL",
  [BASE_CHAIN_ID]: "BASE_RPC_URL",
};

/** Contract address variables; in env mode every one is required. */
const ADDRESS_VARS = [
  "FACTORY_ADDRESS",
  "FEE_VAULT_ADDRESS",
  "FEE_CONSOLIDATOR_ADDRESS",
  "QUOTE_REGISTRY_ADDRESS",
  "CAUSE_REGISTRY_ADDRESS",
  "CAUSE_CATALOG_ADDRESS",
  "CURATOR_REGISTRY_ADDRESS",
  "EPOCH_GOVERNOR_ADDRESS",
  "DONATION_DISTRIBUTOR_ADDRESS",
  "TOKEN_REGISTRY_ADDRESS",
  "VOTING_SCHEME_ADDRESS",
  "TAKEOVER_GOVERNOR_ADDRESS",
] as const;

export type IndexerEnv = {
  chainId: SupportedChainId;
  /** Ponder chain name (`mainnet`, `base`). */
  chainName: IndexerChainName;
  /** Which scheme `votingScheme` is: decides the scheme events that are indexed. */
  votingSchemeKind: VotingSchemeKind;
  /** Where the addresses came from: the bundled deployment record or the `*_ADDRESS` variables. */
  source: "record" | "env";
  /** One or more RPC URLs; Ponder load-balances across them and backs off rate-limited ones. */
  rpcUrls: string[];
  /** Fixed eth_getLogs block range; unset lets Ponder find the provider's limit from its errors. */
  ethGetLogsBlockRange?: number;
  /** Realtime polling interval in ms (Ponder default 1000). */
  pollingInterval?: number;
  factory: Address;
  feeVault: Address;
  feeConsolidator: Address;
  quoteRegistry: Address;
  causeRegistry: Address;
  causeCatalog: Address;
  curatorRegistry: Address;
  epochGovernor: Address;
  donationDistributor: Address;
  tokenRegistry: Address;
  votingScheme: Address;
  takeoverGovernor: Address;
  /** Live-donation rotation governor; the zero address when live mode is not deployed. */
  rotationGovernor: Address;
  startBlock: number;
  /**
   * First block for direct Endaoment org donations (`EntityDonationReceived` from any wallet), for
   * the per-cause donor leaderboards. Defaults to `startBlock`.
   */
  endaomentStartBlock: number;
  /**
   * Index direct Endaoment org donations at all. That source has no address filter, which some RPC
   * providers refuse (`ENDAOMENT_ORG_DONATIONS=off` for them; the donor leaderboards then only
   * show curator vault gifts).
   */
  endaomentOrgDonations: boolean;
};

type Env = Record<string, string | undefined>;

function required(env: Env, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`Missing required environment variable ${key}`);
  return v;
}

function address(env: Env, key: string): Address {
  const v = required(env, key);
  if (!isAddress(v)) throw new Error(`${key} is not a valid address`);
  return v;
}

function optionalInt(env: Env, key: string, what: string): number | undefined {
  const v = env[key];
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${key} must be a positive integer ${what}`);
  return n;
}

/** `CHAIN_ID` (default 1, Ethereum mainnet); only production chains are accepted. */
export function chainIdOf(env: Env): SupportedChainId {
  const raw = env.CHAIN_ID;
  if (raw === undefined || raw === "") return ETHEREUM_CHAIN_ID;
  const n = Number(raw);
  if (!isSupportedChainId(n)) {
    throw new Error(`CHAIN_ID must be one of ${SUPPORTED_CHAIN_IDS.join(", ")} (got ${raw})`);
  }
  return n;
}

function bundledRecord(chainId: SupportedChainId): VaradaDeployment | undefined {
  try {
    return getDeployment(chainId);
  } catch {
    return undefined;
  }
}

/**
 * The scheme kind: `VOTING_SCHEME_KIND` when set, else the deployment record's kind when the
 * indexed scheme is the record's, else the chain default (Zama on Ethereum, Noir on Base).
 */
export function votingSchemeKindOf(env: Env): VotingSchemeKind {
  const forced = env.VOTING_SCHEME_KIND;
  if (forced) {
    if (forced !== "zama" && forced !== "noir") throw new Error("VOTING_SCHEME_KIND must be zama or noir");
    return forced;
  }
  const chainId = chainIdOf(env);
  const rec = bundledRecord(chainId);
  const scheme = env.VOTING_SCHEME_ADDRESS;
  if (rec && (!scheme || scheme.toLowerCase() === rec.votingScheme.toLowerCase())) return rec.votingSchemeKind;
  return DEFAULT_VOTING_SCHEME[chainId];
}

/** `ENDAOMENT_ORG_DONATIONS`: `off` (or `false`/`0`) skips the address-less Endaoment source. */
export function endaomentOrgDonationsOf(env: Env): boolean {
  const v = (env.ENDAOMENT_ORG_DONATIONS ?? "").trim().toLowerCase();
  if (v === "" || v === "on" || v === "true" || v === "1") return true;
  if (v === "off" || v === "false" || v === "0") return false;
  throw new Error("ENDAOMENT_ORG_DONATIONS must be on or off");
}

function rpcUrlsOf(env: Env, chainId: SupportedChainId): string[] {
  const key = `PONDER_RPC_URL_${chainId}`;
  const rpcUrls = (env[key] ?? env[RPC_FALLBACK[chainId]] ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  if (rpcUrls.length === 0) throw new Error(`Missing required environment variable ${key}`);
  for (const u of rpcUrls) {
    if (!/^(https?|wss?):\/\//.test(u)) throw new Error(`${key} entry is not an http(s)/ws(s) URL: ${u}`);
  }
  return rpcUrls;
}

/**
 * Reads and validates indexer configuration for one production chain (`CHAIN_ID`, default 1).
 *
 * Contracts come from one place, never a mix: when no `*_ADDRESS` variable is set they are the
 * chain's bundled deployment record (`contracts/deployments/<id>.json` + `<id>-live.json`, through
 * `@varada/sdk`), with its deploy block as `START_BLOCK` unless that is set; when any is set,
 * all of them and `START_BLOCK` are required (`pnpm deployment-env` prints them from the records).
 */
export function readEnv(env: Env): IndexerEnv {
  const chainId = chainIdOf(env);
  const rpcUrls = rpcUrlsOf(env, chainId);
  const common = {
    chainId,
    chainName: CHAIN_NAMES[chainId],
    votingSchemeKind: votingSchemeKindOf(env),
    rpcUrls,
    ethGetLogsBlockRange: optionalInt(env, "ETH_GET_LOGS_BLOCK_RANGE", "block count"),
    pollingInterval: optionalInt(env, "POLLING_INTERVAL_MS", "number of milliseconds"),
    endaomentOrgDonations: endaomentOrgDonationsOf(env),
  };
  const startOverride = optionalInt(env, "START_BLOCK", "(the deployment block)");

  const anyAddress = ADDRESS_VARS.some((k) => !!env[k]);
  if (!anyAddress) {
    const rec = bundledRecord(chainId);
    if (!rec || rec.deployBlock === 0n) {
      throw new Error(`Missing required environment variable FACTORY_ADDRESS (no deployment record bundled for chain ${chainId})`);
    }
    if (!rec.curatorRegistry) throw new Error(`deployment record of chain ${chainId} has no curatorRegistry`);
    const start = startOverride ?? Number(rec.deployBlock);
    return {
      ...common,
      source: "record",
      factory: rec.factory,
      feeVault: rec.feeVault,
      feeConsolidator: rec.feeConsolidator,
      quoteRegistry: rec.quoteRegistry,
      causeRegistry: rec.causeRegistry,
      causeCatalog: rec.causeCatalog,
      curatorRegistry: rec.curatorRegistry,
      epochGovernor: rec.epochGovernor,
      donationDistributor: rec.donationDistributor,
      tokenRegistry: rec.profileRegistry,
      votingScheme: rec.votingScheme,
      takeoverGovernor: rec.takeoverGovernor,
      rotationGovernor: env.ROTATION_GOVERNOR_ADDRESS
        ? address(env, "ROTATION_GOVERNOR_ADDRESS")
        : (rec.live?.rotationGovernor ?? zeroAddress),
      startBlock: start,
      endaomentStartBlock: optionalInt(env, "ENDAOMENT_START_BLOCK", "block number") ?? start,
    };
  }

  if (startOverride === undefined) throw new Error("Missing required environment variable START_BLOCK");
  return {
    ...common,
    source: "env",
    factory: address(env, "FACTORY_ADDRESS"),
    feeVault: address(env, "FEE_VAULT_ADDRESS"),
    feeConsolidator: address(env, "FEE_CONSOLIDATOR_ADDRESS"),
    quoteRegistry: address(env, "QUOTE_REGISTRY_ADDRESS"),
    causeRegistry: address(env, "CAUSE_REGISTRY_ADDRESS"),
    causeCatalog: address(env, "CAUSE_CATALOG_ADDRESS"),
    curatorRegistry: address(env, "CURATOR_REGISTRY_ADDRESS"),
    epochGovernor: address(env, "EPOCH_GOVERNOR_ADDRESS"),
    donationDistributor: address(env, "DONATION_DISTRIBUTOR_ADDRESS"),
    tokenRegistry: address(env, "TOKEN_REGISTRY_ADDRESS"),
    votingScheme: address(env, "VOTING_SCHEME_ADDRESS"),
    takeoverGovernor: address(env, "TAKEOVER_GOVERNOR_ADDRESS"),
    rotationGovernor: env.ROTATION_GOVERNOR_ADDRESS ? address(env, "ROTATION_GOVERNOR_ADDRESS") : zeroAddress,
    startBlock: startOverride,
    endaomentStartBlock: optionalInt(env, "ENDAOMENT_START_BLOCK", "block number") ?? startOverride,
  };
}
