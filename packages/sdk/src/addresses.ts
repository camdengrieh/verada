import { getAddress, isAddress, zeroAddress, type Address, type Chain } from "viem";
import {
  BASE_CHAIN_ID,
  CHAINS,
  CHAIN_ID,
  DEFAULT_VOTING_SCHEME,
  ETHEREUM_CHAIN_ID,
  assertSupportedChainId,
  isSupportedChainId,
  type SupportedChainId,
  type VotingSchemeKind,
} from "./chain.js";
import { DEPLOYMENT_RECORDS } from "./deployments.generated.js";
import { isOnCurve, type GrumpkinPoint } from "./noir/grumpkin.js";

/** Third-party contracts the SDK talks to, one set per chain. */
export interface ExternalAddresses {
  weth: Address;
  usdc: Address;
  permit2: Address;
  poolManager: Address;
  positionManager: Address;
  stateView: Address;
  /** Uniswap v4 `V4Quoter`. */
  quoter: Address;
  universalRouter: Address;
  uniswapV3Factory: Address;
  uniswapV3QuoterV2: Address;
  uniswapV2Factory: Address;
  uniswapV2Router02: Address;
  endaomentRegistry: Address;
  endaomentOrgFundFactory: Address;
  /** Endaoment fee recipient, read from `registry.treasury()`. */
  endaomentTreasury: Address;
}

/** Third-party mainnet contracts, verified against official docs. */
export const EXTERNAL_ADDRESSES = {
  weth: getAddress("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"),
  usdc: getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  permit2: getAddress("0x000000000022D473030F116dDEE9F6B43aC78BA3"),
  poolManager: getAddress("0x000000000004444c5dc75cB358380D2e3dE08A90"),
  positionManager: getAddress("0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e"),
  stateView: getAddress("0x7ffe42c4a5deea5b0fec41c94c136cf115597227"),
  quoter: getAddress("0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1"),
  universalRouter: getAddress("0x66a9893cc07d91d95644aedd05d03f95e1dba8af"),
  uniswapV3Factory: getAddress("0x1F98431c8aD98523631AE4a59f267346ea31F984"),
  uniswapV3QuoterV2: getAddress("0x5e55C9e631FAE526cd4B0526C4818D6e0a9eF0e3"),
  uniswapV2Factory: getAddress("0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f"),
  uniswapV2Router02: getAddress("0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D"),
  endaomentRegistry: getAddress("0x94106ca9c7e567109a1d39413052887d1f412183"),
  endaomentOrgFundFactory: getAddress("0x10fd9348136dcea154f752fe0b6db45fc298a589"),
  /** Endaoment fee recipient, read from `registry.treasury()`. */
  endaomentTreasury: getAddress("0xd7d78Cf2f7c5a1B2E44080814D2f54a41A151A37"),
} as const satisfies ExternalAddresses;

/**
 * Third-party Base contracts (Uniswap and Circle docs), each checked on Base on 2026-11-22: code
 * present, and the wiring read back (`poolManager()` of the quoter, state view, position manager
 * and router; `factory()` / `WETH9()` of QuoterV2 and the v2 router; `registry()` of the Endaoment
 * factory and `treasury()` of that registry).
 */
export const BASE_EXTERNAL_ADDRESSES = {
  weth: getAddress("0x4200000000000000000000000000000000000006"),
  usdc: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
  permit2: getAddress("0x000000000022D473030F116dDEE9F6B43aC78BA3"),
  poolManager: getAddress("0x498581fF718922c3f8e6A244956aF099B2652b2b"),
  positionManager: getAddress("0x7c5f5a4bbd8fd63184577525326123b519429bdc"),
  stateView: getAddress("0xa3c0c9b65bad0b08107aa264b0f3db444b867a71"),
  quoter: getAddress("0x0d5e0f971ed27fbff6c2837bf31316121532048d"),
  universalRouter: getAddress("0x6ff5693b99212da76ad316178a184ab56d299b43"),
  uniswapV3Factory: getAddress("0x33128a8fC17869897dcE68Ed026d694621f6FDfD"),
  uniswapV3QuoterV2: getAddress("0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a"),
  uniswapV2Factory: getAddress("0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6"),
  uniswapV2Router02: getAddress("0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24"),
  endaomentRegistry: getAddress("0x237b53BCFBd3a114b549dFEc96a9856808f45c94"),
  endaomentOrgFundFactory: getAddress("0x10fD9348136dCea154F752fe0B6dB45Fc298A589"),
  endaomentTreasury: getAddress("0x5E8e5DA3197cef1e50Baf41B550b1cd2cEa93B14"),
} as const satisfies ExternalAddresses;

export const EXTERNAL_ADDRESSES_BY_CHAIN: Readonly<Record<SupportedChainId, ExternalAddresses>> = {
  [ETHEREUM_CHAIN_ID]: EXTERNAL_ADDRESSES,
  [BASE_CHAIN_ID]: BASE_EXTERNAL_ADDRESSES,
};

export function externalAddressesOf(chainId: number): ExternalAddresses {
  return EXTERNAL_ADDRESSES_BY_CHAIN[assertSupportedChainId(chainId)];
}

/**
 * ENSv2 mainnet contracts (docs.ens.domains/learn/deployments, verified on-chain 2026-11-05).
 * The Universal Resolver address is the canonical proxy, which stays stable across upgrades.
 * ENS lives on Ethereum only; Base deployments resolve names through these too.
 */
export const ENS_V2_ADDRESSES = {
  ethRegistry: getAddress("0xf60aba43e1f7f3dab1186ff03b561401c9df85e2"),
  ethRegistrar: getAddress("0xd6d8369e55c94ae8afa714e6cf7ab5be54d5cc81"),
  universalResolver: getAddress("0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"),
} as const satisfies Record<string, Address>;

/**
 * Zama FHEVM protocol contracts on Ethereum mainnet, copied from `@fhevm/solidity` 0.13.4
 * `config/ZamaConfig.sol` (`getEthereumCoprocessorConfig`, chain id 1). Zama is not used on Base.
 */
export const ZAMA_ADDRESSES = {
  acl: getAddress("0xcA2E8f1F656CD25C01F05d0b243Ab1ecd4a8ffb6"),
  coprocessor: getAddress("0xD82385dADa1ae3E969447f20A3164F6213100e75"),
  kmsVerifier: getAddress("0x77627828a55156b04Ac0DC0eb30467f1a552BB03"),
} as const satisfies Record<string, Address>;

/**
 * Settlement asset: the single asset the cause pool and platform share are held in.
 * USDC is the only asset an Endaoment org accepts natively.
 */
export const SETTLEMENT_ASSET = EXTERNAL_ADDRESSES.usdc;

export function settlementAssetOf(chainId: number): Address {
  return externalAddressesOf(chainId).usdc;
}

export const DEPLOYMENT_KEYS = [
  "factory",
  "hook",
  "lpLocker",
  "feeVault",
  "causeRegistry",
  "causeCatalog",
  "epochGovernor",
  "donationDistributor",
  "quoteRegistry",
  "feeConsolidator",
  "profileRegistry",
  "resolver",
  "takeoverGovernor",
  "votingScheme",
] as const;

export type DeploymentKey = (typeof DEPLOYMENT_KEYS)[number];

/**
 * Keys a chain may leave at the zero address and still count as deployed: the ENS resolver only
 * exists on Ethereum (ENS stays on L1), so Base records it as zero.
 */
export const OPTIONAL_DEPLOYMENT_KEYS: Readonly<Record<SupportedChainId, readonly DeploymentKey[]>> = {
  [ETHEREUM_CHAIN_ID]: [],
  [BASE_CHAIN_ID]: ["resolver"],
};

/** Contracts of a `NoirVotingScheme` deployment (recorded only where the scheme is Noir). */
export interface NoirDeployment {
  /** Generated UltraHonk verifier of `circuits/voting/tally`. */
  tallyVerifier: Address;
  /** `NoirBallotChain`, the Poseidon2 chain step. */
  ballotChain: Address;
  /** `ZKTranscriptLib` linked into the verifier. */
  transcriptLib: Address;
  /** Decryptor key id registered as the scheme's default at deploy (`keys(noirKeyId)`). */
  keyId: number;
  /**
   * The registered decryptor public keys this build trusts, by key id (`noirKeys` in the record,
   * reviewed against `keys(id)` on chain). Ballots are only built for a poll whose pinned key id is
   * listed here and whose key, as read from the RPC, equals the listed point, so an RPC cannot swap
   * in a key of its own. A rotation adds the new key here, and releases the site, before
   * `setDefaultKey`. Always includes `keyId`.
   */
  keys: Readonly<Record<number, GrumpkinPoint>>;
}

/** The continuous-donation (live) contracts, from `<chainId>-live.json`. */
export interface LiveDeployment {
  liveHook: Address;
  liveVault: Address;
  rotationGovernor: Address;
}

export interface VaradaDeployment extends Record<DeploymentKey, Address> {
  chainId: SupportedChainId;
  /** Block at which the factory was deployed (0 until deployed). */
  deployBlock: bigint;
  /** Which private-ballot scheme `votingScheme` is (from the record: Noir fields present). */
  votingSchemeKind: VotingSchemeKind;
  /** Noir scheme contracts; present iff `votingSchemeKind === "noir"`. */
  noir?: NoirDeployment;
  curatorRegistry?: Address;
  live?: LiveDeployment;
}

/** Placeholder deployment: all Varada contracts are the zero address until deploy. */
export const PLACEHOLDER_DEPLOYMENT: VaradaDeployment = {
  chainId: CHAIN_ID,
  deployBlock: 0n,
  votingSchemeKind: "zama",
  factory: zeroAddress,
  hook: zeroAddress,
  lpLocker: zeroAddress,
  feeVault: zeroAddress,
  causeRegistry: zeroAddress,
  causeCatalog: zeroAddress,
  epochGovernor: zeroAddress,
  donationDistributor: zeroAddress,
  quoteRegistry: zeroAddress,
  feeConsolidator: zeroAddress,
  profileRegistry: zeroAddress,
  resolver: zeroAddress,
  takeoverGovernor: zeroAddress,
  votingScheme: zeroAddress,
};

export function isDeployed(deployment: VaradaDeployment): boolean {
  const optional: readonly DeploymentKey[] = isSupportedChainId(deployment.chainId)
    ? OPTIONAL_DEPLOYMENT_KEYS[deployment.chainId]
    : [];
  return DEPLOYMENT_KEYS.every((k) => optional.includes(k) || deployment[k] !== zeroAddress);
}

const NOIR_ADDRESS_KEYS = ["tallyVerifier", "ballotChain", "transcriptLib"] as const;

function addressField(rec: Record<string, unknown>, key: string, path = key): Address {
  const value = rec[key];
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    throw new Error(`deployment.${path} is not a valid address`);
  }
  return getAddress(value);
}

const FIELD_HEX = /^0x[0-9a-fA-F]{1,64}$/;

/** `noirKeys`: `{"<keyId>": {"x": "0x…", "y": "0x…"}}`, every point on Grumpkin. */
function noirKeysField(value: unknown): Readonly<Record<number, GrumpkinPoint>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("deployment.noirKeys must be an object of key id to {x, y}");
  }
  const out: Record<number, GrumpkinPoint> = {};
  for (const [id, p] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[1-9][0-9]{0,9}$/.test(id) || Number(id) > 0xffffffff) throw new Error(`deployment.noirKeys.${id}: key id must be a positive uint32`);
    const { x, y } = (p ?? {}) as { x?: unknown; y?: unknown };
    if (typeof x !== "string" || typeof y !== "string" || !FIELD_HEX.test(x) || !FIELD_HEX.test(y)) {
      throw new Error(`deployment.noirKeys.${id} must be {x, y} as 0x hex`);
    }
    const point = { x: BigInt(x), y: BigInt(y) };
    if (!isOnCurve(point)) throw new Error(`deployment.noirKeys.${id} is not a Grumpkin point`);
    out[Number(id)] = Object.freeze(point);
  }
  if (Object.keys(out).length === 0) throw new Error("deployment.noirKeys is empty");
  return Object.freeze(out);
}

/**
 * Validates and normalizes an untyped deployment record (e.g. parsed JSON of
 * `contracts/deployments/<chainId>.json`, optionally with the `-live.json` fields under `live`).
 * Addresses are checksummed; missing or malformed fields throw. The chain must be supported
 * (and equal `expectedChainId` when given). The voting scheme kind comes from the record: the Noir
 * fields (`tallyVerifier`, `ballotChain`, `transcriptLib`, `noirKeyId`, `noirKeys`) make it `noir`;
 * a chain whose default scheme is Noir (Base) must carry them.
 */
export function loadDeployment(input: unknown, expectedChainId?: SupportedChainId): VaradaDeployment {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("deployment must be an object");
  }
  const rec = input as Record<string, unknown>;
  if (!isSupportedChainId(rec.chainId)) {
    throw new Error(`deployment chainId must be one of ${Object.keys(CHAINS).join(", ")}`);
  }
  if (expectedChainId !== undefined && rec.chainId !== expectedChainId) {
    throw new Error(`deployment chainId must be ${expectedChainId}`);
  }
  const chainId = rec.chainId;
  const out: VaradaDeployment = { ...PLACEHOLDER_DEPLOYMENT, chainId };
  for (const key of DEPLOYMENT_KEYS) out[key] = addressField(rec, key);
  if (rec.deployBlock !== undefined) {
    const block = BigInt(rec.deployBlock as string | number | bigint);
    if (block < 0n) throw new RangeError("deployment.deployBlock must be non-negative");
    out.deployBlock = block;
  }

  const hasNoir = NOIR_ADDRESS_KEYS.some((k) => rec[k] !== undefined) || rec.noirKeyId !== undefined || rec.noirKeys !== undefined;
  if (hasNoir || DEFAULT_VOTING_SCHEME[chainId] === "noir") {
    const [tallyVerifier, ballotChain, transcriptLib] = NOIR_ADDRESS_KEYS.map((k) => addressField(rec, k));
    const keyId = Number(rec.noirKeyId);
    if (!Number.isInteger(keyId) || keyId < 1 || keyId > 0xffffffff) {
      throw new Error("deployment.noirKeyId must be a positive uint32");
    }
    const keys = noirKeysField(rec.noirKeys);
    if (!keys[keyId]) throw new Error(`deployment.noirKeys has no entry for noirKeyId ${keyId}`);
    out.votingSchemeKind = "noir";
    out.noir = { tallyVerifier: tallyVerifier!, ballotChain: ballotChain!, transcriptLib: transcriptLib!, keyId, keys };
  }

  if (rec.curatorRegistry !== undefined) out.curatorRegistry = addressField(rec, "curatorRegistry");
  if (rec.live !== undefined) {
    if (typeof rec.live !== "object" || rec.live === null) throw new TypeError("deployment.live must be an object");
    const live = rec.live as Record<string, unknown>;
    out.live = {
      liveHook: addressField(live, "liveHook", "live.liveHook"),
      liveVault: addressField(live, "liveVault", "live.liveVault"),
      rotationGovernor: addressField(live, "rotationGovernor", "live.rotationGovernor"),
    };
  }
  return out;
}

/** The voting scheme a deployment uses (from its record). */
export function votingSchemeOf(deployment: Pick<VaradaDeployment, "votingSchemeKind">): VotingSchemeKind {
  return deployment.votingSchemeKind;
}

const deploymentCache = new Map<SupportedChainId, VaradaDeployment>();

/** The reviewed live deployment of a chain (bundled from `contracts/deployments`). */
export function getDeployment(chainId: number): VaradaDeployment {
  const id = assertSupportedChainId(chainId);
  let d = deploymentCache.get(id);
  if (!d) {
    const records = DEPLOYMENT_RECORDS as Partial<Record<string, unknown>>;
    const rec = records[String(id)];
    if (rec === undefined) throw new Error(`no deployment record bundled for chain ${id}`);
    d = loadDeployment(rec, id);
    deploymentCache.set(id, d);
  }
  return d;
}

/** Everything chain-specific, in one place. */
export interface ChainConfig {
  chainId: SupportedChainId;
  chain: Chain;
  /** Scheme the chain's governors use, from its deployment record. */
  votingScheme: VotingSchemeKind;
  external: ExternalAddresses;
  settlementAsset: Address;
  deployment: VaradaDeployment;
  /** Zama protocol contracts (Ethereum only). */
  zama?: typeof ZAMA_ADDRESSES;
  /** ENSv2 contracts on Ethereum, the chain names resolve on. */
  ens: typeof ENS_V2_ADDRESSES;
}

export function getChainConfig(chainId: number): ChainConfig {
  const id = assertSupportedChainId(chainId);
  const deployment = getDeployment(id);
  const external = EXTERNAL_ADDRESSES_BY_CHAIN[id];
  return {
    chainId: id,
    chain: CHAINS[id],
    votingScheme: deployment.votingSchemeKind,
    external,
    settlementAsset: external.usdc,
    deployment,
    ...(id === ETHEREUM_CHAIN_ID ? { zama: ZAMA_ADDRESSES } : {}),
    ens: ENS_V2_ADDRESSES,
  };
}
