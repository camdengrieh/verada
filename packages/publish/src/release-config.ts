// Site release configuration from a deployment record (contracts/deployments/<chain>.json).
//
// The published bundle ships `config.json` next to the pages, and at runtime it OVERRIDES the
// build-time NEXT_PUBLIC_* values (apps/web/src/lib/config.ts, mergeRuntimeConfig). A release
// therefore writes both from the same record: the build env, so prerendered pages agree, and a
// production config.json that replaces the repository's development copy (which points at
// localhost). Pure functions; the CLI's `release-config` command prints them.
import { readFileSync } from "node:fs";
import { dirname, join, basename } from "node:path";

export const ETHEREUM_CHAIN_ID = 1;
export const BASE_CHAIN_ID = 8453;
export const RELEASE_CHAIN_IDS = [ETHEREUM_CHAIN_ID, BASE_CHAIN_ID] as const;
export type ReleaseChainId = (typeof RELEASE_CHAIN_IDS)[number];
export type VotingSchemeKind = "zama" | "noir";

/** The parent ENS name stays on Ethereum L1 for every chain's site. */
export const ENS_PARENT_NAME = "varada.eth";

/**
 * Private-RPC defaults per chain when the release names none (`PRIVATE_RPC_URLS`). Ethereum keeps the
 * web app's built-in list; Base gets public Base endpoints so no browser read goes to an Ethereum RPC.
 */
export const DEFAULT_PRIVATE_RPC_URLS: Record<ReleaseChainId, string[] | undefined> = {
  1: undefined,
  8453: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
};

/** Deployment record key -> NEXT_PUBLIC_* suffix and config.json key. All are required. */
export const WEB_ADDRESS_KEYS = {
  factory: ["FACTORY_ADDRESS", "factoryAddress"],
  feeVault: ["VAULT_ADDRESS", "vaultAddress"],
  epochGovernor: ["GOVERNOR_ADDRESS", "governorAddress"],
  donationDistributor: ["DONATION_DISTRIBUTOR_ADDRESS", "donationDistributorAddress"],
  profileRegistry: ["PROFILE_REGISTRY_ADDRESS", "profileRegistryAddress"],
  votingScheme: ["VOTING_SCHEME_ADDRESS", "votingSchemeAddress"],
  takeoverGovernor: ["TAKEOVER_GOVERNOR_ADDRESS", "takeoverGovernorAddress"],
  curatorRegistry: ["CURATOR_REGISTRY_ADDRESS", "curatorRegistryAddress"],
} as const;

/** Fields a record must carry to be a Noir deployment (same rule as the SDK's `votingSchemeOf`). */
export const NOIR_RECORD_KEYS = ["tallyVerifier", "ballotChain"] as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/;
const SWARM_REF = /^(0x)?[0-9a-fA-F]{64}$/;

/** Longest banner text; the web app caps `siteNotice` at the same length (apps/web/src/lib/config.ts). */
export const SITE_NOTICE_MAX = 300;

export type DeploymentRecord = Record<string, unknown>;

export interface ReleaseInputs {
  /** Comma-separated or list; required unless `dryRun` or `noIndexer`. */
  indexerUrls?: string | string[];
  /**
   * Ship the site without an indexer (`NO_INDEXER=1`): it reads the chain directly. Replaces
   * `indexerUrls`; naming both is an error. Views that only the indexer can serve (the cause
   * catalogue, discover, activity, stats) are unavailable in such a build.
   */
  noIndexer?: boolean;
  /** Banner text above the site header (`SITE_NOTICE`), written to config.json `siteNotice`. */
  siteNotice?: string;
  publisherUrl?: string;
  swarmGatewayUrl?: string;
  reportsPackRef?: string;
  /** Chain 1 only: explicit Zama relayer URL (the web default is the publisher's proxy). */
  zamaRelayerUrl?: string;
  anonRpcNetwork?: string;
  /** Comma-separated or list; defaults per chain (DEFAULT_PRIVATE_RPC_URLS). */
  privateRpcUrls?: string | string[];
  walletConnectProjectId?: string;
  /** Allow missing service URLs (dry-run builds). Production releases must name them. */
  dryRun?: boolean;
}

export interface ReleaseConfig {
  chainId: ReleaseChainId;
  votingScheme: VotingSchemeKind;
  /** NEXT_PUBLIC_* build env. An empty string means "unset it". */
  env: Record<string, string>;
  /** The production config.json written into the export. */
  runtime: Record<string, unknown>;
  warnings: string[];
}

export function votingSchemeOfRecord(record: DeploymentRecord): VotingSchemeKind {
  return NOIR_RECORD_KEYS.every((k) => typeof record[k] === "string" && ADDRESS.test(record[k] as string))
    ? "noir"
    : "zama";
}

function list(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : v.split(","))
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function isLocal(u: string): boolean {
  try {
    const h = new URL(u).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".localhost") || h === "0.0.0.0";
  } catch {
    return false;
  }
}

function checkUrl(name: string, u: string, errors: string[], { https }: { https: boolean }): void {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    errors.push(`${name}: not a URL: ${u}`);
    return;
  }
  if (isLocal(u)) errors.push(`${name}: ${u} is a local address; the published site must use public URLs`);
  if (https && parsed.protocol !== "https:") errors.push(`${name}: ${u} must be https (the site is served over https)`);
  if (!https && !/^(https?|wss?):$/.test(parsed.protocol)) errors.push(`${name}: ${u} has an unsupported scheme`);
}

/**
 * Builds the release env and config.json for `record` (and its optional `-live` companion).
 * Throws with every problem listed when the record or the inputs cannot make a production release.
 */
export function releaseConfig(record: DeploymentRecord, inputs: ReleaseInputs = {}, live?: DeploymentRecord): ReleaseConfig {
  const errors: string[] = [];
  const warnings: string[] = [];
  const chainId = Number(record.chainId);
  if (!(RELEASE_CHAIN_IDS as readonly number[]).includes(chainId)) {
    throw new Error(`deployment record: chainId ${String(record.chainId)} is not a production chain (1 or 8453)`);
  }
  const chain = chainId as ReleaseChainId;
  if (live && live.chainId !== undefined && Number(live.chainId) !== chain) {
    errors.push(`live record is for chain ${String(live.chainId)}, the main record for ${chain}`);
  }
  const scheme = votingSchemeOfRecord(record);
  if (chain === BASE_CHAIN_ID && scheme !== "noir") {
    errors.push(`a Base record must carry the Noir fields (${NOIR_RECORD_KEYS.join(", ")}); Zama does not run on Base`);
  }
  if (chain === ETHEREUM_CHAIN_ID && scheme !== "zama") {
    errors.push("the Ethereum record carries Noir fields; Ethereum keeps the Zama scheme");
  }

  const block = Number(record.deployBlock);
  if (!Number.isSafeInteger(block) || block <= 0) errors.push("deployBlock must be a positive integer");

  const env: Record<string, string> = {
    NEXT_PUBLIC_CHAIN_ID: String(chain),
    NEXT_PUBLIC_FACTORY_DEPLOY_BLOCK: String(block),
    NEXT_PUBLIC_ENS_PARENT_NAME: ENS_PARENT_NAME,
    // Never in a published build.
    NEXT_PUBLIC_DEV_PLAIN_BALLOTS: "",
    NEXT_PUBLIC_DEV_STACK: "",
    NEXT_PUBLIC_DEV_WALLET_KEY: "",
  };
  // The scheme comes from the record, never the operator's shell (a stray NEXT_PUBLIC_VOTING_SCHEME
  // would otherwise win in the browser), and the app's own per-chain RPC defaults apply.
  env.NEXT_PUBLIC_VOTING_SCHEME = scheme;
  env.NEXT_PUBLIC_RPC_URL = "";
  const runtime: Record<string, unknown> = { chainId: chain, votingScheme: scheme };

  for (const [key, [envName, configKey]] of Object.entries(WEB_ADDRESS_KEYS)) {
    const v = record[key];
    if (typeof v !== "string" || !ADDRESS.test(v) || ZERO.test(v)) {
      errors.push(`deployment record: ${key} is missing or not a non-zero address`);
      continue;
    }
    env[`NEXT_PUBLIC_${envName}`] = v;
    runtime[configKey] = v;
  }
  runtime.factoryDeployBlock = block;

  const indexerUrls = list(inputs.indexerUrls);
  if (inputs.noIndexer) {
    if (indexerUrls.length) errors.push("NO_INDEXER is set together with INDEXER_URLS; choose one");
    // An explicit empty value (formatShellEnv exports it instead of unsetting it): an unset variable
    // would fall back to the localhost build default.
    env.NEXT_PUBLIC_INDEXER_URLS = "";
    runtime.indexerUrls = [];
    warnings.push("NO_INDEXER: the site reads the chain directly; the cause catalogue, discover, activity and stats views need an indexer and will be unavailable");
  } else {
    if (indexerUrls.length === 0) {
      if (inputs.dryRun) warnings.push("no INDEXER_URLS: the dry-run export keeps the build default (localhost); a release must name them");
      else errors.push("INDEXER_URLS is required for a release (comma-separated https URLs of this chain's indexer, or NO_INDEXER=1 for a chain-reads-only site)");
    }
    indexerUrls.forEach((u) => checkUrl("INDEXER_URLS", u, errors, { https: true }));
    if (indexerUrls.length) {
      env.NEXT_PUBLIC_INDEXER_URLS = indexerUrls.join(",");
      runtime.indexerUrls = indexerUrls;
    }
  }

  const publisherUrl = list(inputs.publisherUrl)[0];
  if (publisherUrl) {
    checkUrl("PUBLISHER_URL", publisherUrl, errors, { https: true });
    env.NEXT_PUBLIC_PUBLISHER_URL = publisherUrl;
    runtime.publisherUrl = publisherUrl;
  } else {
    env.NEXT_PUBLIC_PUBLISHER_URL = "";
    warnings.push("no PUBLISHER_URL: logo and metadata uploads are off in this build");
  }
  const gateway = list(inputs.swarmGatewayUrl)[0];
  if (gateway) {
    checkUrl("SWARM_GATEWAY_URL", gateway, errors, { https: true });
    env.NEXT_PUBLIC_SWARM_GATEWAY_URL = gateway;
    runtime.swarmGatewayUrl = gateway;
  } else env.NEXT_PUBLIC_SWARM_GATEWAY_URL = "";

  const reports = inputs.reportsPackRef?.trim();
  if (reports) {
    if (!SWARM_REF.test(reports)) errors.push("REPORTS_PACK_REF must be a 32-byte hex Swarm reference");
    env.NEXT_PUBLIC_REPORTS_PACK_REF = reports;
    runtime.reportsPackRef = reports;
  } else env.NEXT_PUBLIC_REPORTS_PACK_REF = "";

  // Zama: only Ethereum. On Base the scheme is Noir and the ballot never touches a relayer.
  const zama = inputs.zamaRelayerUrl?.trim();
  if (chain === BASE_CHAIN_ID) {
    if (zama) errors.push("ZAMA_RELAYER_URL is set for a Base release; Base uses the Noir scheme and needs no relayer");
    env.NEXT_PUBLIC_ZAMA_RELAYER_URL = "";
  } else if (zama) {
    checkUrl("ZAMA_RELAYER_URL", zama, errors, { https: true });
    env.NEXT_PUBLIC_ZAMA_RELAYER_URL = zama;
    runtime.zamaRelayerUrl = zama;
  } else env.NEXT_PUBLIC_ZAMA_RELAYER_URL = "";

  env.NEXT_PUBLIC_ANON_RPC_NETWORK = inputs.anonRpcNetwork?.trim() || "nym";
  const rpcs = list(inputs.privateRpcUrls);
  const privateRpcUrls = rpcs.length ? rpcs : DEFAULT_PRIVATE_RPC_URLS[chain];
  privateRpcUrls?.forEach((u) => checkUrl("PRIVATE_RPC_URLS", u, errors, { https: true }));
  env.NEXT_PUBLIC_PRIVATE_RPC_URLS = privateRpcUrls?.join(",") ?? "";
  runtime.privateRpc = {
    network: env.NEXT_PUBLIC_ANON_RPC_NETWORK,
    ...(privateRpcUrls ? { rpcUrls: privateRpcUrls } : {}),
  };
  if (inputs.walletConnectProjectId?.trim()) {
    env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID = inputs.walletConnectProjectId.trim();
    runtime.walletConnectProjectId = env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
  }
  runtime.ensParentName = ENS_PARENT_NAME;

  const notice = inputs.siteNotice?.replace(/\s+/g, " ").trim();
  if (notice) {
    if (notice.length > SITE_NOTICE_MAX) errors.push(`SITE_NOTICE is ${notice.length} characters; the limit is ${SITE_NOTICE_MAX}`);
    env.NEXT_PUBLIC_SITE_NOTICE = notice;
    runtime.siteNotice = notice;
  } else env.NEXT_PUBLIC_SITE_NOTICE = "";

  if (errors.length) throw new Error(`release config:\n  - ${errors.join("\n  - ")}`);
  return { chainId: chain, votingScheme: scheme, env, runtime, warnings };
}

/** Variables whose empty value means something other than "unset" (an empty indexer list, not the localhost default). */
const EMPTY_IS_A_VALUE = new Set(["NEXT_PUBLIC_INDEXER_URLS"]);

/** `export NAME='value'` / `unset NAME` lines for `eval` in a POSIX shell or zsh. */
export function formatShellEnv(env: Record<string, string>): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return Object.entries(env)
    .map(([k, v]) => (v === "" && !EMPTY_IS_A_VALUE.has(k) ? `unset ${k}` : `export ${k}=${q(v)}`))
    .join("\n");
}

/** Reads `<dir>/<chain>.json` and, when present, `<dir>/<chain>-live.json`. */
export function readDeploymentRecords(path: string): { record: DeploymentRecord; live?: DeploymentRecord } {
  const record = JSON.parse(readFileSync(path, "utf8")) as DeploymentRecord;
  const livePath = join(dirname(path), basename(path).replace(/\.json$/, "-live.json"));
  let live: DeploymentRecord | undefined;
  try {
    live = JSON.parse(readFileSync(livePath, "utf8")) as DeploymentRecord;
  } catch {
    live = undefined;
  }
  return { record, live };
}
