// Pure parts of the Base service rollout (infra/scripts/base-rollout.mjs): turning the live mainnet
// task definition into a Base one, and planning the AWS calls. No AWS, docker or network access here,
// so `node --test infra/scripts` covers all of it.
//
// Why separate Base services, not a Base switch on the mainnet ones: the mainnet indexer and
// publisher keep serving Ethereum (legacy coins, the Zama keeper, the x402 facilitator) unchanged,
// each Ponder process indexes one chain into its own schema, and a bad Base rollout or rollback can
// never take the Ethereum services down. The Base task definitions live in their own families
// (`<mainnet family>-base`), so revisions and rollbacks of the two chains never interleave.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const BASE_CHAIN_ID = 8453;

/** The live account and the hand-registered mainnet services (docs/DEPLOYMENT.md, "Base production"). */
export const LIVE = {
  account: "614091683970",
  region: "eu-north-1",
  indexer: {
    cluster: "Varada-dev-Indexer-ClusterEB0386A7-vs74FG1Ui1bO",
    service: "Varada-dev-Indexer-Service9571FDD8-ZI9ulMNnkI9a",
    container: "indexer",
  },
  publisher: {
    cluster: "Varada-dev-Publisher-ClusterEB0386A7-A2dBkSidbVTI",
    service: "Varada-dev-Publisher-Service9571FDD8-qwlYdei03X20",
    container: "publisher",
  },
};

/** Fields describe-task-definition returns that register-task-definition rejects. */
export const READ_ONLY_TASKDEF_FIELDS = [
  "taskDefinitionArn",
  "revision",
  "status",
  "requiresAttributes",
  "compatibilities",
  "registeredAt",
  "registeredBy",
  "deregisteredAt",
];

/** Deployment record key -> indexer env (same table as services/indexer/scripts/deployment-env.ts). */
export const INDEXER_RECORD_ENV = {
  factory: "FACTORY_ADDRESS",
  feeVault: "FEE_VAULT_ADDRESS",
  feeConsolidator: "FEE_CONSOLIDATOR_ADDRESS",
  quoteRegistry: "QUOTE_REGISTRY_ADDRESS",
  causeRegistry: "CAUSE_REGISTRY_ADDRESS",
  causeCatalog: "CAUSE_CATALOG_ADDRESS",
  epochGovernor: "EPOCH_GOVERNOR_ADDRESS",
  donationDistributor: "DONATION_DISTRIBUTOR_ADDRESS",
  profileRegistry: "TOKEN_REGISTRY_ADDRESS",
  takeoverGovernor: "TAKEOVER_GOVERNOR_ADDRESS",
  votingScheme: "VOTING_SCHEME_ADDRESS",
  curatorRegistry: "CURATOR_REGISTRY_ADDRESS",
};

/** Deployment record key -> publisher env (infra/lib/config.ts PUBLISHER_CHAIN_ENV). */
export const PUBLISHER_RECORD_ENV = {
  epochGovernor: "EPOCH_GOVERNOR_ADDRESS",
  votingScheme: "VOTING_SCHEME_ADDRESS",
  takeoverGovernor: "TAKEOVER_GOVERNOR_ADDRESS",
  factory: "FACTORY_ADDRESS",
  curatorRegistry: "CURATOR_REGISTRY_ADDRESS",
  feeVault: "FEE_VAULT_ADDRESS",
  donationDistributor: "DONATION_DISTRIBUTOR_ADDRESS",
};

/**
 * Variables that describe the Ethereum deployment and must never reach a Base task: every one is
 * removed from the copied definition before the Base values are written. Anything not matched here is
 * kept from mainnet and listed in the plan's `kept` so the operator can review it.
 */
export const CHAIN_SPECIFIC_ENV = [
  /^CHAIN_ID$/,
  /_ADDRESS$/,
  /^START_BLOCK$/,
  /_START_BLOCK$/,
  /^FACTORY_DEPLOY_BLOCK$/,
  /^DATABASE_SCHEMA$/,
  /^PONDER_RPC_URL_\d+$/,
  /^BASE_RPC_URL$/,
  /^ZAMA_/,
  /^NOIR_/,
  /^INDEXER_URL$/,
];

/** Features that stay on the mainnet publisher only (one writer each). */
export const PUBLISHER_BASE_OFF = {
  ARKIV_ENABLED: "false",
  X402_FACILITATOR_ENABLED: "false",
};

/**
 * Keeper tuning for Base's 45-minute epochs (services/publisher README "Epoch schedule"); the mainnet
 * task's values are for weekly epochs. The lookback spans 12 hours, past tallyGrace (2 h) and the fee
 * vault's settleGrace (45 min) plus an epoch, so an epoch's fallbacks apply before it leaves the
 * lookback. Each token costs about one finalizeEpoch per epoch, so the per-run cap is raised.
 * `--set` overrides any of them.
 */
export const PUBLISHER_BASE_KEEPER = {
  KEEPER_INTERVAL_SECONDS: "120",
  KEEPER_LOOKBACK_EPOCHS: "16",
  KEEPER_MAX_TX_PER_RUN: "60",
  KEEPER_IDLE_EPOCHS: "8",
};

export const DEFAULTS = {
  /** JSON secret readable by the Base indexer task (the rollout grants its execution role). */
  indexerSecret: "varada/dev/base",
  /** The existing publisher secret: its execution role can already read it. */
  publisherSecret: "varada/dev/publisher",
  rpcField: "baseRpcUrl",
  noirKeyField: "noirDecryptorKey",
  keeperKeyField: "keeperPrivateKey",
  /** Env name the Base keeper reads the Noir decryptor secret key from (services/publisher, WP5). */
  noirKeyEnv: "NOIR_DECRYPTOR_KEY",
  /** CloudFront and ALB header that admits a request to a Base target group. */
  originHeader: "X-Varada-Origin",
  /** ALB listener rule priority for the Base rule (mainnet's CloudFront rule is 1). */
  rulePriority: 10,
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/;

export function readRecords(dir, chainId = BASE_CHAIN_ID) {
  const record = JSON.parse(readFileSync(join(dir, `${chainId}.json`), "utf8"));
  let live;
  try {
    live = JSON.parse(readFileSync(join(dir, `${chainId}-live.json`), "utf8"));
  } catch {
    live = undefined;
  }
  return { record, live };
}

/** Checks a Base record (and live record) and returns the address map. Throws on any problem. */
export function checkBaseRecord(record, live) {
  const errors = [];
  if (Number(record.chainId) !== BASE_CHAIN_ID) errors.push(`record chainId is ${record.chainId}, expected ${BASE_CHAIN_ID}`);
  if (live && Number(live.chainId) !== BASE_CHAIN_ID) errors.push(`live record chainId is ${live.chainId}`);
  for (const k of ["tallyVerifier", "ballotChain"]) {
    if (typeof record[k] !== "string" || !ADDRESS.test(record[k])) errors.push(`record lacks the Noir field ${k}`);
  }
  const block = Number(record.deployBlock);
  if (!Number.isSafeInteger(block) || block <= 0) errors.push("deployBlock must be a positive integer");
  for (const k of new Set([...Object.keys(INDEXER_RECORD_ENV), ...Object.keys(PUBLISHER_RECORD_ENV)])) {
    const v = record[k];
    if (typeof v !== "string" || !ADDRESS.test(v) || ZERO.test(v)) errors.push(`record: ${k} is not a non-zero address`);
  }
  if (live && (typeof live.rotationGovernor !== "string" || !ADDRESS.test(live.rotationGovernor))) {
    errors.push("live record: rotationGovernor is not an address");
  }
  if (errors.length) throw new Error(`Base deployment record:\n  - ${errors.join("\n  - ")}`);
  return { block };
}

/** `varada_base_<tag>` with the tag reduced to Postgres identifier characters (max 63 bytes). */
export function baseSchema(imageTag) {
  const t = String(imageTag).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!t) throw new Error("image tag is empty");
  return `varada_base_${t}`.slice(0, 63);
}

/** Secrets Manager `valueFrom` for one JSON field of a secret. */
export function secretRef(secretArn, field) {
  if (!/^arn:aws[\w-]*:secretsmanager:/.test(secretArn)) throw new Error(`not a secret ARN: ${secretArn}`);
  return `${secretArn}:${field}::`;
}

/** The repository part of an image URI (`<registry>/<repo>`), without the tag or digest. */
export function imageRepository(image) {
  const at = image.indexOf("@");
  const noDigest = at >= 0 ? image.slice(0, at) : image;
  const slash = noDigest.lastIndexOf("/");
  const colon = noDigest.lastIndexOf(":");
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}

function setEnv(list, name, value) {
  const i = list.findIndex((e) => e.name === name);
  if (i >= 0) list[i] = { name, value: String(value) };
  else list.push({ name, value: String(value) });
}

function sortByName(list) {
  return list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Turns the live mainnet task definition (describe-task-definition's `taskDefinition`, or the whole
 * output) into the Base one. `opts`:
 *   kind: "indexer" | "publisher"; record, live: the Base records; image: full image URI;
 *   secretArn: ARN of the secret holding the Base fields; rpcField, noirKeyField, keeperKeyField;
 *   keeperSecretArn (publisher, default secretArn); schema (indexer); indexerUrl (publisher);
 *   keeperDryRun (publisher, default true); set: {NAME: value}; unset: [NAME];
 *   container (default by kind); familySuffix (default "-base").
 * Returns { taskDef, removed, kept, set } for review.
 */
export function baseTaskDefinition(current, opts) {
  const src = structuredClone(current.taskDefinition ?? current);
  const kind = opts.kind;
  if (kind !== "indexer" && kind !== "publisher") throw new Error("kind must be indexer or publisher");
  const { block } = checkBaseRecord(opts.record, opts.live);
  for (const f of READ_ONLY_TASKDEF_FIELDS) delete src[f];
  if (!src.family) throw new Error("task definition has no family");
  src.family = `${src.family.replace(/-base$/, "")}${opts.familySuffix ?? "-base"}`;

  const name = opts.container ?? LIVE[kind].container;
  const c = (src.containerDefinitions ?? []).find((d) => d.name === name);
  if (!c) throw new Error(`no container named ${name} in the task definition`);
  if (!opts.image) throw new Error("image is required");
  c.image = opts.image;

  const removed = [];
  const env = [];
  for (const e of c.environment ?? []) {
    if (CHAIN_SPECIFIC_ENV.some((re) => re.test(e.name)) || (opts.unset ?? []).includes(e.name)) removed.push(e.name);
    else env.push({ ...e });
  }
  const secrets = [];
  for (const s of c.secrets ?? []) {
    if (CHAIN_SPECIFIC_ENV.some((re) => re.test(s.name)) || (opts.unset ?? []).includes(s.name)) removed.push(`${s.name} (secret)`);
    else secrets.push({ ...s });
  }
  const kept = env.map((e) => e.name).concat(secrets.map((s) => `${s.name} (secret)`));

  const rpc = secretRef(opts.secretArn, opts.rpcField ?? DEFAULTS.rpcField);
  const set = {};
  const put = (k, v) => {
    setEnv(env, k, v);
    set[k] = String(v);
  };
  const putSecret = (k, valueFrom) => {
    const i = secrets.findIndex((s) => s.name === k);
    if (i >= 0) secrets.splice(i, 1);
    secrets.push({ name: k, valueFrom });
    set[k] = `<secret ${valueFrom}>`;
  };

  put("CHAIN_ID", BASE_CHAIN_ID);
  put("START_BLOCK", block);
  if (kind === "indexer") {
    for (const [k, envName] of Object.entries(INDEXER_RECORD_ENV)) put(envName, opts.record[k]);
    if (opts.live) put("ROTATION_GOVERNOR_ADDRESS", opts.live.rotationGovernor);
    if (!opts.schema) throw new Error("schema is required for the indexer (each Ponder build needs a fresh schema)");
    put("DATABASE_SCHEMA", opts.schema);
    // The indexer reads PONDER_RPC_URL_<chain>. ETH_RPC_URL is kept from mainnet: off Ethereum the
    // indexer resolves ENS names through it, so it must stay an Ethereum RPC.
    putSecret(`PONDER_RPC_URL_${BASE_CHAIN_ID}`, rpc);
  } else {
    for (const [k, envName] of Object.entries(PUBLISHER_RECORD_ENV)) put(envName, opts.record[k]);
    if (opts.live) put("ROTATION_GOVERNOR_ADDRESS", opts.live.rotationGovernor);
    put("FACTORY_DEPLOY_BLOCK", block);
    if (opts.indexerUrl) {
      if (!/^https:\/\//.test(opts.indexerUrl)) throw new Error("indexerUrl must be https");
      put("INDEXER_URL", opts.indexerUrl.replace(/\/+$/, ""));
    } else if (!opts.allowMissingIndexerUrl) {
      throw new Error("indexerUrl (the Base indexer's https URL) is required for the publisher");
    }
    for (const [k, v] of Object.entries(PUBLISHER_BASE_OFF)) put(k, v);
    for (const [k, v] of Object.entries(PUBLISHER_BASE_KEEPER)) put(k, v);
    put("KEEPER_ENABLED", "true");
    put("KEEPER_DRY_RUN", opts.keeperDryRun === false ? "false" : "true");
    // The keeper's Base RPC (services/publisher env BASE_RPC_URL). ETH_RPC_URL is kept from mainnet:
    // it names Ethereum RPCs on every chain (the x402 facilitator settles there).
    putSecret("BASE_RPC_URL", rpc);
    const keeperArn = opts.keeperSecretArn ?? opts.secretArn;
    putSecret(opts.noirKeyEnv ?? DEFAULTS.noirKeyEnv, secretRef(keeperArn, opts.noirKeyField ?? DEFAULTS.noirKeyField));
    // The tally signer only pays gas; by default the mainnet keeper's key, funded on Base.
    putSecret("KEEPER_PRIVATE_KEY", secretRef(keeperArn, opts.keeperKeyField ?? DEFAULTS.keeperKeyField));
  }
  for (const [k, v] of Object.entries(opts.set ?? {})) put(k, v);

  c.environment = sortByName(env);
  c.secrets = sortByName(secrets);
  const log = c.logConfiguration;
  if (log?.logDriver === "awslogs" && log.options?.["awslogs-stream-prefix"]) {
    log.options["awslogs-stream-prefix"] = `${log.options["awslogs-stream-prefix"].replace(/-base$/, "")}-base`;
  }
  src.tags = [...(src.tags ?? []).filter((t) => t.key !== "varada:chain"), { key: "varada:chain", value: String(BASE_CHAIN_ID) }];
  if (src.tags.length === 0) delete src.tags;
  return { taskDef: src, removed: removed.sort(), kept: kept.filter((k) => !(k.replace(" (secret)", "") in set)).sort(), set };
}

/** Name of the Base service next to a mainnet service (`...-Service<hash>-<id>` -> `...-Base`). */
export function baseServiceName(kind) {
  return kind === "indexer" ? "Varada-dev-Indexer-Base" : "Varada-dev-Publisher-Base";
}

/**
 * Deployment settings for a Base service: one task at a time (stop the old task, then start the
 * new one). Two Ponder processes on the shared database double its connections (about 29 each) next
 * to the live mainnet indexer, and two keepers would race the same tally transactions. The circuit
 * breaker is kept from mainnet.
 */
export function baseDeploymentConfiguration(mainnetConfig) {
  return { ...(mainnetConfig ?? {}), maximumPercent: 100, minimumHealthyPercent: 0 };
}

/** Throws unless `/api/chain` of an indexer URL answers chain id 8453 (never the mainnet indexer). */
export async function assertBaseIndexer(url, fetchImpl = fetch) {
  const u = `${url.replace(/\/+$/, "")}/api/chain`;
  let body;
  try {
    const res = await fetchImpl(u, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw new Error(`${u}: not a Base indexer (${e instanceof Error ? e.message : String(e)}); is it the Base one, and is it up?`);
  }
  if (Number(body?.chainId) !== BASE_CHAIN_ID) throw new Error(`${u} serves chain ${String(body?.chainId)}, not ${BASE_CHAIN_ID}`);
}

/**
 * create-service input for the Base service, copied from the mainnet service's description
 * (describe-services `services[0]`): network, launch type or capacity providers, platform version,
 * deployment configuration and exec settings. `targetGroupArn` attaches it to a load balancer.
 */
export function baseServiceInput(mainnet, { kind, serviceName, taskDefinition, targetGroupArn, containerPort, desiredCount = 1 }) {
  const input = {
    cluster: mainnet.clusterArn,
    serviceName: serviceName ?? baseServiceName(kind),
    taskDefinition,
    desiredCount,
    networkConfiguration: mainnet.networkConfiguration,
    deploymentConfiguration: baseDeploymentConfiguration(mainnet.deploymentConfiguration),
    enableExecuteCommand: mainnet.enableExecuteCommand ?? false,
    propagateTags: "TASK_DEFINITION",
    tags: [{ key: "varada:chain", value: String(BASE_CHAIN_ID) }],
  };
  if (mainnet.capacityProviderStrategy?.length) input.capacityProviderStrategy = mainnet.capacityProviderStrategy;
  else input.launchType = mainnet.launchType ?? "FARGATE";
  if (mainnet.platformVersion) input.platformVersion = mainnet.platformVersion;
  if (targetGroupArn) {
    input.loadBalancers = [{ targetGroupArn, containerName: LIVE[kind].container, containerPort }];
    // Indexer: up to an hour of backfill before /ready answers (mainnet uses the same grace).
    input.healthCheckGracePeriodSeconds = mainnet.healthCheckGracePeriodSeconds ?? (kind === "indexer" ? 3600 : 60);
  }
  return input;
}

/** create-target-group input copied from the mainnet target group (describe-target-groups entry). */
export function baseTargetGroupInput(mainnetTg, { kind }) {
  return {
    Name: kind === "indexer" ? "varada-indexer-base" : "varada-publisher-base",
    Protocol: mainnetTg.Protocol,
    Port: mainnetTg.Port,
    VpcId: mainnetTg.VpcId,
    TargetType: mainnetTg.TargetType ?? "ip",
    HealthCheckProtocol: mainnetTg.HealthCheckProtocol,
    HealthCheckPath: mainnetTg.HealthCheckPath,
    HealthCheckIntervalSeconds: mainnetTg.HealthCheckIntervalSeconds,
    HealthCheckTimeoutSeconds: mainnetTg.HealthCheckTimeoutSeconds,
    HealthyThresholdCount: mainnetTg.HealthyThresholdCount,
    UnhealthyThresholdCount: mainnetTg.UnhealthyThresholdCount,
    Matcher: mainnetTg.Matcher,
    Tags: [{ Key: "varada:chain", Value: String(BASE_CHAIN_ID) }],
  };
}

/** Listener rule that forwards requests carrying the Base distribution's origin token. */
export function baseListenerRuleInput({ listenerArn, targetGroupArn, token, priority = DEFAULTS.rulePriority, header = DEFAULTS.originHeader }) {
  if (!/^[0-9a-f]{32,}$/.test(token)) throw new Error("origin token must be >= 32 lowercase hex characters");
  return {
    ListenerArn: listenerArn,
    Priority: priority,
    Conditions: [{ Field: "http-header", HttpHeaderConfig: { HttpHeaderName: header, Values: [token] } }],
    Actions: [{ Type: "forward", TargetGroupArn: targetGroupArn }],
    Tags: [{ Key: "varada:chain", Value: String(BASE_CHAIN_ID) }],
  };
}

const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
const ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac";

/**
 * CloudFront DistributionConfig for the Base API. With the mainnet distribution's config it is a copy
 * with a new caller reference, comment, origin id and origin token; without one it is the same shape
 * the CDK stack builds (HTTP-only origin, no caching, all viewer headers but Host).
 */
export function baseDistributionConfig({ kind, albDnsName, token, callerReference, mainnetConfig, header = DEFAULTS.originHeader }) {
  const originId = `varada-${kind}-base`;
  const methods =
    kind === "indexer"
      ? { Quantity: 3, Items: ["GET", "HEAD", "OPTIONS"], CachedMethods: { Quantity: 2, Items: ["GET", "HEAD"] } }
      : { Quantity: 7, Items: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"], CachedMethods: { Quantity: 2, Items: ["GET", "HEAD"] } };
  if (mainnetConfig) {
    const cfg = structuredClone(mainnetConfig);
    cfg.CallerReference = callerReference;
    cfg.Comment = `Varada Base (${BASE_CHAIN_ID}) ${kind} API`;
    cfg.Aliases = { Quantity: 0 };
    const o = cfg.Origins.Items[0];
    o.Id = originId;
    o.DomainName = albDnsName;
    const others = (o.CustomHeaders?.Items ?? []).filter((h) => h.HeaderName.toLowerCase() !== header.toLowerCase());
    o.CustomHeaders = { Quantity: others.length + 1, Items: [...others, { HeaderName: header, HeaderValue: token }] };
    cfg.Origins = { Quantity: 1, Items: [o] };
    cfg.DefaultCacheBehavior.TargetOriginId = originId;
    if (cfg.CacheBehaviors?.Items?.length) cfg.CacheBehaviors.Items.forEach((b) => (b.TargetOriginId = originId));
    if (cfg.ViewerCertificate?.ACMCertificateArn) cfg.ViewerCertificate = { CloudFrontDefaultCertificate: true };
    return cfg;
  }
  return {
    CallerReference: callerReference,
    Comment: `Varada Base (${BASE_CHAIN_ID}) ${kind} API`,
    Enabled: true,
    PriceClass: "PriceClass_100",
    HttpVersion: "http2and3",
    Origins: {
      Quantity: 1,
      Items: [
        {
          Id: originId,
          DomainName: albDnsName,
          CustomOriginConfig: {
            HTTPPort: 80,
            HTTPSPort: 443,
            OriginProtocolPolicy: "http-only",
            OriginReadTimeout: 60,
            OriginKeepaliveTimeout: 60,
            OriginSslProtocols: { Quantity: 1, Items: ["TLSv1.2"] },
          },
          CustomHeaders: { Quantity: 1, Items: [{ HeaderName: header, HeaderValue: token }] },
        },
      ],
    },
    DefaultCacheBehavior: {
      TargetOriginId: originId,
      ViewerProtocolPolicy: "https-only",
      AllowedMethods: methods,
      CachePolicyId: CACHING_DISABLED,
      OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST,
      Compress: false,
    },
  };
}

/** Inline policy letting an execution role read one secret (the Base secret for the indexer). */
export function secretReadPolicy(secretArn) {
  return {
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Action: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"], Resource: secretArn }],
  };
}

/** Dockerfile of the catalogue layer: the base image plus the catalogue at /catalog (mainnet pattern). */
export function catalogDockerfile(baseImage) {
  return `FROM ${baseImage}\nCOPY --chown=node:node catalog /catalog\nENV CATALOG_SOURCE=/catalog\n`;
}

/** docker --platform for a task definition's runtimePlatform (Fargate default x86_64). */
export function dockerPlatform(taskDef) {
  const arch = (taskDef.taskDefinition ?? taskDef).runtimePlatform?.cpuArchitecture;
  return arch === "ARM64" ? "linux/arm64" : "linux/amd64";
}

/** `latestVersion()` and `rootOf(uint32)` of CauseCatalog. */
export const CATALOG_SELECTORS = { latestVersion: "0xc07f47d4", rootOf: "0x64257a8f" };

/** The Base CauseCatalog's latest root, read with two eth_calls (read-only). */
export async function readCatalogRoot(rpcUrl, catalog, fetchImpl = fetch) {
  const call = async (data) => {
    const res = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: catalog, data }, "latest"] }),
    });
    const j = await res.json();
    if (typeof j.result !== "string") throw new Error(`eth_call to ${catalog} failed: ${JSON.stringify(j).slice(0, 200)}`);
    return j.result;
  };
  const version = BigInt(await call(CATALOG_SELECTORS.latestVersion));
  if (version === 0n) throw new Error("the catalogue has no published version");
  const root = await call(`${CATALOG_SELECTORS.rootOf}${version.toString(16).padStart(64, "0")}`);
  return `0x${root.slice(2, 66)}`;
}
