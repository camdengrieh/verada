import { getDeployment, isSupportedChainId, type VaradaDeployment, type VotingSchemeKind } from "@varada/sdk";
import { getAddress, zeroAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import { defaultBackoffMaxMs } from "./keeper/backoff.js";

const blank = (v: unknown) => (v === undefined || v === "" ? undefined : v);

const int = (def: number, min: number, max: number) =>
  z.preprocess(blank, z.coerce.number().int().min(min).max(max).default(def));

const flag = (def: boolean) =>
  z.preprocess(
    blank,
    z
      .enum(["true", "false", "1", "0", "yes", "no"])
      .default(def ? "true" : "false")
      .transform((v) => v === "true" || v === "1" || v === "yes"),
  );

const optionalUrl = z.preprocess(
  blank,
  z
    .string()
    .url()
    .refine((u) => /^https?:\/\//.test(u), "must be http(s)")
    .transform((u) => u.replace(/\/+$/, ""))
    .optional(),
);
const optionalString = z.preprocess(blank, z.string().optional());
const optionalAddress = z.preprocess(
  blank,
  z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 20-byte hex address")
    .transform((s) => getAddress(s.toLowerCase()) as Address)
    .optional(),
);
/** One or more http(s) URLs, comma-separated (tried in order through a viem fallback transport). */
const optionalUrlList = z.preprocess(
  blank,
  z
    .string()
    .transform((s) => s.split(",").map((u) => u.trim()).filter(Boolean))
    .refine((list) => list.length > 0 && list.every((u) => /^https?:\/\/[^\s]+$/.test(u)), "must be http(s) URLs")
    .optional(),
);

const EnvSchema = z.object({
  PORT: int(42070, 1, 65_535),
  /** Swarm gateway (ethersphere/swarm-gateway) base URL uploads go through. */
  BEE_GATEWAY_URL: optionalUrl,
  /** Sent verbatim as the `Authorization` header; the gateway compares it to its AUTH_SECRET. */
  BEE_GATEWAY_AUTH_SECRET: optionalString,
  /**
   * Base URL that serves the Bee `GET /stamps/{batchId}` endpoint. swarm-gateway does not proxy
   * `/stamps`, so point this at the Bee API (internal). Defaults to BEE_GATEWAY_URL.
   */
  BEE_STAMPS_URL: optionalUrl,
  SWARM_BATCH_ID: z.preprocess(
    blank,
    z
      .string()
      .regex(/^(0x)?[0-9a-fA-F]{64}$/, "must be a 32-byte hex batch id")
      .transform((s) => s.replace(/^0x/, "").toLowerCase())
      .optional(),
  ),
  /** Gateway browsers read from (e.g. https://gw.varada.xyz); used to build returned URLs. */
  PUBLIC_GATEWAY_URL: optionalUrl,
  /** Public indexer API base URL (the mirror job reads /api/tokens and /api/causes). */
  INDEXER_URL: optionalUrl,
  /** Ethereum chain id the mirrored records belong to. */
  CHAIN_ID: int(1, 1, 2 ** 31 - 1),
  ARKIV_CHAIN: z.preprocess(blank, z.enum(["rabdi", "localhost"]).default("rabdi")),
  ARKIV_ACCESS_KEY: optionalString,
  ARKIV_PRIVATE_KEY: z.preprocess(
    blank,
    z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex key")
      .transform((s) => s as Hex)
      .optional(),
  ),
  ARKIV_RPC_URL: optionalUrl,
  ARKIV_ENABLED: flag(false),
  /** Plan and log Arkiv writes without sending them. */
  ARKIV_DRY_RUN: flag(false),
  /** Comma-separated origins and `*.` wildcard-suffix patterns. Empty means any origin. */
  CORS_ALLOWED_ORIGINS: optionalString,
  RATE_LIMIT_RPS: int(1, 1, 10_000),
  RATE_LIMIT_BURST: int(20, 1, 100_000),
  TRUST_PROXY_HOPS: int(1, 0, 5),
  MAX_LOGO_BYTES: int(2 * 1024 * 1024, 1024, 16 * 1024 * 1024),
  MAX_METADATA_BYTES: int(64 * 1024, 1024, 1024 * 1024),
  JOB_INTERVAL_SECONDS: int(60, 5, 86_400),
  /** Passed through by GET /site when set. */
  SITE_FEED_OWNER: z.preprocess(
    blank,
    z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/)
      .transform((s) => getAddress(s.toLowerCase()) as Address)
      .optional(),
  ),
  SITE_FEED_MANIFEST: z.preprocess(blank, z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/).optional()),
  /** Tally keeper signer (secret). Only needs ETH for gas. */
  KEEPER_PRIVATE_KEY: z.preprocess(
    blank,
    z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex key")
      .transform((s) => s as Hex)
      .optional(),
  ),
  /**
   * Ethereum RPC URL(s), comma-separated (secret: URLs may carry API keys). The keeper's RPC on
   * chain 1, and the mainnet x402 facilitator's on every chain.
   */
  ETH_RPC_URL: optionalUrlList,
  /** Base RPC URL(s) for the keeper with `CHAIN_ID=8453` (secret). Falls back to ETH_RPC_URL. */
  BASE_RPC_URL: optionalUrlList,
  /** Keeper RPC URL(s) on any chain (secret); overrides ETH_RPC_URL / BASE_RPC_URL for the keeper. */
  KEEPER_RPC_URL: optionalUrlList,
  /**
   * Fill unset contract addresses (governors, scheme, vaults, factory and its deploy block,
   * consolidator, quote registry, live hook and vault, curator registry) from the SDK's bundled
   * deployment record of `CHAIN_ID`. Default: on for Base (8453), off for Ethereum (1), whose
   * keeper keeps reading exactly the variables it is given.
   */
  KEEPER_DEPLOYMENT_DEFAULTS: z.preprocess(blank, z.enum(["true", "false", "1", "0", "yes", "no"]).optional()),
  /** `zama` or `noir`; default from the chain's deployment record (Ethereum: zama, Base: noir). */
  VOTING_SCHEME_KIND: z.preprocess(blank, z.enum(["zama", "noir"]).optional()),
  /**
   * Noir decryptor secret (secret; Secrets Manager field `noirDecryptorKey`): a bare `0x` scalar,
   * several comma-separated (rotation overlap), or the keygen JSON `{"sk":"0x…","pk":{"x","y"}}`,
   * `{"keys":[…]}` or an array of those (`parseNoirDecryptorKeys`; README "Decryptor key").
   */
  NOIR_DECRYPTOR_KEY: optionalString,
  /** Development only: path of a file holding the same value. NOIR_DECRYPTOR_KEY wins. */
  NOIR_DECRYPTOR_KEY_FILE: optionalString,
  /** Native Barretenberg binary (default `$BB`, else `bb` on the PATH; the image installs the pinned one). */
  BB_PATH: optionalString,
  /** Compiled tally circuit JSON (default: the one shipped with @varada/sdk). */
  NOIR_TALLY_CIRCUIT: optionalString,
  /** A `bb prove` running longer is killed and the batch retried later. */
  NOIR_PROVE_TIMEOUT_SECONDS: int(600, 10, 3_600),
  /** First block of the keeper's log scans (Noir ballots, live fees); default FACTORY_DEPLOY_BLOCK. */
  KEEPER_LOG_FROM_BLOCK: z.preprocess(blank, z.coerce.bigint().nonnegative().optional()),
  /** Blocks per eth_getLogs request of those scans. */
  KEEPER_LOG_CHUNK: int(10_000, 100, 1_000_000),
  /** Blocks below the head the incremental Noir ballot log scan stops at (reorg margin; Base: 2 s blocks). */
  KEEPER_LOG_CONFIRMATIONS: int(5, 0, 1_000),
  /** Per-request timeout of the keeper RPC, and how long a sent transaction's receipt is awaited. */
  KEEPER_RPC_TIMEOUT_SECONDS: int(30, 1, 3_600),
  KEEPER_RECEIPT_TIMEOUT_SECONDS: int(300, 10, 7_200),
  /** `FeeConsolidator` and its `QuoteRegistry`: the keeper keeps route pool references fresh. */
  FEE_CONSOLIDATOR_ADDRESS: optionalAddress,
  QUOTE_REGISTRY_ADDRESS: optionalAddress,
  KEEPER_REFERENCE_SYNC: flag(true),
  /** Least seconds between two `syncReference` calls of a pool. */
  KEEPER_REFERENCE_MIN_INTERVAL_SECONDS: int(3_600, 60, 7 * 86_400),
  /** A reference that would move is synced at the latest this long after its last move (sooner once a step reaches the cap). */
  KEEPER_REFERENCE_MAX_AGE_SECONDS: int(6 * 3_600, 60, 7 * 86_400),
  /** Live mode's hook and vault: held fees are retried and credit past threshold is flushed. */
  LIVE_HOOK_ADDRESS: optionalAddress,
  LIVE_VAULT_ADDRESS: optionalAddress,
  KEEPER_LIVE_UPKEEP: flag(true),
  KEEPER_ENABLED: flag(false),
  /** Plan, estimate and log keeper transactions without decrypting or sending. */
  KEEPER_DRY_RUN: flag(false),
  KEEPER_MAX_TX_PER_RUN: int(10, 1, 1_000),
  /** Epochs followed per token. Epochs can be as short as 5 minutes: size it in time (see README "Epoch schedule"). */
  KEEPER_LOOKBACK_EPOCHS: int(4, 1, 500),
  /** Epochs without fees, ballots, pin changes or a launch before a token counts as idle (0: open every epoch). */
  KEEPER_IDLE_EPOCHS: int(2, 0, 52),
  /** Indexer lag past which its activity listing is not trusted (every current epoch is opened). */
  KEEPER_INDEXER_MAX_LAG_SECONDS: int(600, 30, 86_400),
  KEEPER_INTERVAL_SECONDS: int(300, 30, 86_400),
  /**
   * Longest wait between retries of a failing keeper step. Default: 5 run intervals, at least 10
   * minutes, at most 6 hours (`defaultBackoffMaxMs`); keep it well under `tallyGrace`.
   */
  KEEPER_BACKOFF_MAX_SECONDS: z.preprocess(blank, z.coerce.number().int().min(60).max(6 * 3_600).optional()),
  EPOCH_GOVERNOR_ADDRESS: optionalAddress,
  VOTING_SCHEME_ADDRESS: optionalAddress,
  TAKEOVER_GOVERNOR_ADDRESS: optionalAddress,
  /** Live mode's `RotationGovernor`: the keeper drives live tokens' rotation rounds. Unset: off. */
  ROTATION_GOVERNOR_ADDRESS: optionalAddress,
  /** Rounds before each live token's next round re-read every run (close, outcome, finalize). */
  KEEPER_LOOKBACK_ROUNDS: int(24, 1, 720),
  /** `FeeVault` and `DonationDistributor`: the keeper settles and donates finalized epochs. Both unset: off. */
  FEE_VAULT_ADDRESS: optionalAddress,
  DONATION_DISTRIBUTOR_ADDRESS: optionalAddress,
  /** Token discovery fallback when the indexer is down: `TokenCreated` logs from this factory. */
  FACTORY_ADDRESS: optionalAddress,
  FACTORY_DEPLOY_BLOCK: z.preprocess(blank, z.coerce.bigint().nonnegative().optional()),
  /** Overrides the Zama relayer URL of the chain preset (mainnet). */
  ZAMA_RELAYER_URL: optionalUrl,
  /** Zama relayer API key (secret), sent as the relayer's API-key header. Required on mainnet. */
  ZAMA_RELAYER_API_KEY: optionalString,
  /** Body cap of the browser relayer proxy (`/api/zama-relayer/*`). */
  ZAMA_PROXY_MAX_BODY_BYTES: int(1024 * 1024, 1024, 8 * 1024 * 1024),
  /** Per-IP token bucket of the relayer proxy; an encrypted ballot is a few requests plus polling. */
  ZAMA_PROXY_RATE_LIMIT_RPS: int(2, 1, 10_000),
  ZAMA_PROXY_RATE_LIMIT_BURST: int(60, 1, 100_000),
  // ---- curator agents
  /** `CuratorRegistry`; `POST /agents/reports` checks report signatures against its signers. */
  CURATOR_REGISTRY_ADDRESS: optionalAddress,
  MAX_REPORT_BYTES: int(512 * 1024, 4 * 1024, 4 * 1024 * 1024),
  // ---- mainnet x402 facilitator (CDP does not settle on Ethereum mainnet)
  X402_FACILITATOR_ENABLED: flag(false),
  /** Bearer token the indexer sends (secret). */
  X402_FACILITATOR_TOKEN: optionalString,
  /** The platform's mainnet treasury: the only payee this facilitator settles for. */
  X402_FACILITATOR_PAY_TO: optionalAddress,
  X402_FACILITATOR_NETWORK: z.preprocess(blank, z.string().regex(/^eip155:\d+$/).default("eip155:1")),
  X402_FACILITATOR_USDC: optionalAddress,
  /** 1Claw agent holding the settlement key (allowlisted to USDC only in its 1Claw policy). */
  X402_ONECLAW_AGENT_ID: optionalString,
  /** 1Claw agent API key (secret). */
  X402_ONECLAW_API_KEY: optionalString,
  ONECLAW_BASE_URL: optionalUrl,
  /** Development and fork tests only: a local settlement key instead of 1Claw (secret). */
  X402_FACILITATOR_PRIVATE_KEY: z.preprocess(
    blank,
    z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex key")
      .transform((s) => s as Hex)
      .optional(),
  ),
});

export type PublisherEnv = z.infer<typeof EnvSchema>;

export interface PublisherConfig {
  port: number;
  swarm: {
    gatewayUrl?: string;
    authSecret?: string;
    stampsUrl?: string;
    batchId?: string;
    publicGatewayUrl?: string;
  };
  indexerUrl?: string;
  chainId: number;
  arkiv: {
    enabled: boolean;
    dryRun: boolean;
    chain: "rabdi" | "localhost";
    accessKey?: string;
    privateKey?: Hex;
    rpcUrl?: string;
  };
  corsOrigins: string[];
  rateRps: number;
  rateBurst: number;
  trustProxyHops: number;
  maxLogoBytes: number;
  maxMetadataBytes: number;
  jobIntervalMs: number;
  siteFeed: { owner?: Address; manifest?: string };
  keeper: KeeperConfig;
  curatorRegistry?: Address;
  maxReportBytes: number;
  facilitator: FacilitatorConfig;
  zamaProxy: ZamaProxyConfig;
  /** ETH_RPC_URL: Ethereum mainnet RPCs (the x402 facilitator settles there on every chain). */
  ethRpcUrls: string[];
}

/** Browser relayer proxy: uses the same relayer URL and API key as the keeper. */
export interface ZamaProxyConfig {
  /** Relayer base URL (no `/v2`); Zama's mainnet relayer when unset. */
  upstreamUrl?: string;
  /** Unset: the proxy answers 503. */
  apiKey?: string;
  maxBodyBytes: number;
  rateRps: number;
  rateBurst: number;
}

export interface FacilitatorConfig {
  enabled: boolean;
  token?: string;
  payTo?: Address;
  network: string;
  usdc?: Address;
  oneClaw?: { agentId: string; apiKey: string; baseUrl?: string };
  privateKey?: Hex;
}

export interface KeeperConfig {
  enabled: boolean;
  dryRun: boolean;
  privateKey?: Hex;
  rpcUrls: string[];
  epochGovernor?: Address;
  votingScheme?: Address;
  takeoverGovernor?: Address;
  /** Live mode; rotation rounds are left alone when unset. */
  rotationGovernor?: Address;
  /** With `donationDistributor`: finalized epochs are settled and distributed. */
  feeVault?: Address;
  donationDistributor?: Address;
  factory?: Address;
  factoryDeployBlock?: bigint;
  maxTxPerRun: number;
  lookbackEpochs: number;
  /** See `RotationDeps.lookbackRounds`. */
  lookbackRounds: number;
  /** See `KeeperDeps.idleEpochs`. */
  idleEpochs: number;
  /** See `KeeperDeps.maxIndexerLagSeconds`. */
  maxIndexerLagSeconds: number;
  intervalMs: number;
  /** Cap of a failing step's backoff (KEEPER_BACKOFF_MAX_SECONDS, default `defaultBackoffMaxMs(intervalMs)`). */
  backoffMaxMs: number;
  zamaRelayerUrl?: string;
  zamaRelayerApiKey?: string;
  /** Explicit VOTING_SCHEME_KIND; unset: the chain's deployment record decides (see the job). */
  votingSchemeKind?: VotingSchemeKind;
  noir: NoirKeeperConfig;
  /** First block of the Noir ballot and live fee log scans. */
  logFromBlock?: bigint;
  logChunk: bigint;
  /** KEEPER_LOG_CONFIRMATIONS: the Noir ballot scan's reorg margin, in blocks. */
  logConfirmations: bigint;
  rpcTimeoutMs: number;
  receiptTimeoutMs: number;
  feeConsolidator?: Address;
  quoteRegistry?: Address;
  referenceSync: boolean;
  referenceMinIntervalSeconds: number;
  referenceMaxAgeSeconds: number;
  liveHook?: Address;
  liveVault?: Address;
  liveUpkeep: boolean;
  /** Whether unset addresses came from the deployment record (KEEPER_DEPLOYMENT_DEFAULTS). */
  deploymentDefaults: boolean;
}

export interface NoirKeeperConfig {
  /** The decryptor secret JSON (never logged). */
  decryptorKey?: string;
  decryptorKeyFile?: string;
  bb?: string;
  circuitPath?: string;
  proveTimeoutMs: number;
}

const isOn = (v: string | undefined, def: boolean) => (v === undefined ? def : v === "true" || v === "1" || v === "yes");

/** The bundled deployment record of a supported chain, or undefined. */
function deploymentOf(chainId: number): VaradaDeployment | undefined {
  return isSupportedChainId(chainId) ? getDeployment(chainId) : undefined;
}
const nz = (a: Address | undefined) => (a && a !== zeroAddress ? a : undefined);

/** Reads and validates publisher configuration. Throws with the offending variable names only. */
export function readConfig(env: Record<string, string | undefined>): PublisherConfig {
  const r = EnvSchema.safeParse(env);
  if (!r.success) {
    // Never echo values: some of these are secrets.
    const names = [...new Set(r.error.issues.map((i) => i.path.join(".")))].join(", ");
    throw new Error(`Invalid publisher environment: ${names}`);
  }
  const e = r.data;
  const deploymentDefaults = isOn(e.KEEPER_DEPLOYMENT_DEFAULTS, e.CHAIN_ID === 8453);
  const d = deploymentDefaults ? deploymentOf(e.CHAIN_ID) : undefined;
  const keeperRpc = e.KEEPER_RPC_URL ?? (e.CHAIN_ID === 8453 ? (e.BASE_RPC_URL ?? e.ETH_RPC_URL) : e.ETH_RPC_URL) ?? [];
  return {
    port: e.PORT,
    swarm: {
      gatewayUrl: e.BEE_GATEWAY_URL,
      authSecret: e.BEE_GATEWAY_AUTH_SECRET,
      stampsUrl: e.BEE_STAMPS_URL ?? e.BEE_GATEWAY_URL,
      batchId: e.SWARM_BATCH_ID,
      publicGatewayUrl: e.PUBLIC_GATEWAY_URL,
    },
    indexerUrl: e.INDEXER_URL,
    chainId: e.CHAIN_ID,
    arkiv: {
      enabled: e.ARKIV_ENABLED,
      dryRun: e.ARKIV_DRY_RUN,
      chain: e.ARKIV_CHAIN,
      accessKey: e.ARKIV_ACCESS_KEY,
      privateKey: e.ARKIV_PRIVATE_KEY,
      rpcUrl: e.ARKIV_RPC_URL,
    },
    corsOrigins: (e.CORS_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    rateRps: e.RATE_LIMIT_RPS,
    rateBurst: e.RATE_LIMIT_BURST,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    maxLogoBytes: e.MAX_LOGO_BYTES,
    maxMetadataBytes: e.MAX_METADATA_BYTES,
    jobIntervalMs: e.JOB_INTERVAL_SECONDS * 1000,
    siteFeed: {
      owner: e.SITE_FEED_OWNER,
      manifest: e.SITE_FEED_MANIFEST?.replace(/^0x/, "").toLowerCase(),
    },
    keeper: {
      enabled: e.KEEPER_ENABLED,
      dryRun: e.KEEPER_DRY_RUN,
      privateKey: e.KEEPER_PRIVATE_KEY,
      rpcUrls: keeperRpc,
      epochGovernor: e.EPOCH_GOVERNOR_ADDRESS ?? nz(d?.epochGovernor),
      votingScheme: e.VOTING_SCHEME_ADDRESS ?? nz(d?.votingScheme),
      takeoverGovernor: e.TAKEOVER_GOVERNOR_ADDRESS ?? nz(d?.takeoverGovernor),
      rotationGovernor: e.ROTATION_GOVERNOR_ADDRESS ?? nz(d?.live?.rotationGovernor),
      feeVault: e.FEE_VAULT_ADDRESS ?? nz(d?.feeVault),
      donationDistributor: e.DONATION_DISTRIBUTOR_ADDRESS ?? nz(d?.donationDistributor),
      factory: e.FACTORY_ADDRESS ?? nz(d?.factory),
      factoryDeployBlock: e.FACTORY_DEPLOY_BLOCK ?? (d && d.deployBlock > 0n ? d.deployBlock : undefined),
      maxTxPerRun: e.KEEPER_MAX_TX_PER_RUN,
      lookbackEpochs: e.KEEPER_LOOKBACK_EPOCHS,
      lookbackRounds: e.KEEPER_LOOKBACK_ROUNDS,
      idleEpochs: e.KEEPER_IDLE_EPOCHS,
      maxIndexerLagSeconds: e.KEEPER_INDEXER_MAX_LAG_SECONDS,
      intervalMs: e.KEEPER_INTERVAL_SECONDS * 1000,
      backoffMaxMs: e.KEEPER_BACKOFF_MAX_SECONDS !== undefined ? e.KEEPER_BACKOFF_MAX_SECONDS * 1000 : defaultBackoffMaxMs(e.KEEPER_INTERVAL_SECONDS * 1000),
      zamaRelayerUrl: e.ZAMA_RELAYER_URL,
      zamaRelayerApiKey: e.ZAMA_RELAYER_API_KEY,
      votingSchemeKind: e.VOTING_SCHEME_KIND,
      noir: {
        decryptorKey: e.NOIR_DECRYPTOR_KEY,
        decryptorKeyFile: e.NOIR_DECRYPTOR_KEY_FILE,
        bb: e.BB_PATH,
        circuitPath: e.NOIR_TALLY_CIRCUIT,
        proveTimeoutMs: e.NOIR_PROVE_TIMEOUT_SECONDS * 1000,
      },
      logFromBlock: e.KEEPER_LOG_FROM_BLOCK ?? e.FACTORY_DEPLOY_BLOCK ?? (d && d.deployBlock > 0n ? d.deployBlock : undefined),
      logChunk: BigInt(e.KEEPER_LOG_CHUNK),
      logConfirmations: BigInt(e.KEEPER_LOG_CONFIRMATIONS),
      rpcTimeoutMs: e.KEEPER_RPC_TIMEOUT_SECONDS * 1000,
      receiptTimeoutMs: e.KEEPER_RECEIPT_TIMEOUT_SECONDS * 1000,
      feeConsolidator: e.FEE_CONSOLIDATOR_ADDRESS ?? nz(d?.feeConsolidator),
      quoteRegistry: e.QUOTE_REGISTRY_ADDRESS ?? nz(d?.quoteRegistry),
      referenceSync: e.KEEPER_REFERENCE_SYNC,
      referenceMinIntervalSeconds: e.KEEPER_REFERENCE_MIN_INTERVAL_SECONDS,
      referenceMaxAgeSeconds: e.KEEPER_REFERENCE_MAX_AGE_SECONDS,
      liveHook: e.LIVE_HOOK_ADDRESS ?? nz(d?.live?.liveHook),
      liveVault: e.LIVE_VAULT_ADDRESS ?? nz(d?.live?.liveVault),
      liveUpkeep: e.KEEPER_LIVE_UPKEEP,
      deploymentDefaults: d !== undefined,
    },
    ethRpcUrls: e.ETH_RPC_URL ?? [],
    curatorRegistry: e.CURATOR_REGISTRY_ADDRESS ?? nz(d?.curatorRegistry),
    maxReportBytes: e.MAX_REPORT_BYTES,
    facilitator: {
      enabled: e.X402_FACILITATOR_ENABLED,
      token: e.X402_FACILITATOR_TOKEN,
      payTo: e.X402_FACILITATOR_PAY_TO,
      network: e.X402_FACILITATOR_NETWORK,
      usdc: e.X402_FACILITATOR_USDC,
      oneClaw:
        e.X402_ONECLAW_AGENT_ID && e.X402_ONECLAW_API_KEY
          ? { agentId: e.X402_ONECLAW_AGENT_ID, apiKey: e.X402_ONECLAW_API_KEY, baseUrl: e.ONECLAW_BASE_URL }
          : undefined,
      privateKey: e.X402_FACILITATOR_PRIVATE_KEY,
    },
    zamaProxy: {
      upstreamUrl: e.ZAMA_RELAYER_URL,
      apiKey: e.ZAMA_RELAYER_API_KEY,
      maxBodyBytes: e.ZAMA_PROXY_MAX_BODY_BYTES,
      rateRps: e.ZAMA_PROXY_RATE_LIMIT_RPS,
      rateBurst: e.ZAMA_PROXY_RATE_LIMIT_BURST,
    },
  };
}
