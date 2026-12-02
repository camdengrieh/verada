#!/usr/bin/env node
// Base (8453) production rollout of the indexer and the publisher keeper, next to the live mainnet
// services. The live services are hand-registered ECS task definitions (never `cdk deploy` them: the
// CDK path drops the baked catalogue and other hand-made settings), so this script follows the same
// pattern: copy the live mainnet task definition, change only what makes it Base, register it in its
// own `-base` family, and create or update a separate Base service in the same cluster.
//
//   node infra/scripts/base-rollout.mjs indexer --dry-run            # prints the task definition; no AWS
//   node infra/scripts/base-rollout.mjs publisher --dry-run --indexer-url https://<base indexer>
//   aws login && node infra/scripts/base-rollout.mjs indexer         # build, push, register, edge, service
//   node infra/scripts/base-rollout.mjs publisher --indexer-url https://<base indexer> [--live-keeper]
//
// Options:
//   --dry-run              no AWS or docker call: print the Base task definition and the plan
//   --current <file>       mainnet task definition (describe-task-definition JSON). Dry run default: the
//                          example in infra/scripts/fixtures; a real run always reads the live one
//   --commit <rev>         commit the image is built from (default HEAD); built in a clean worktree
//   --image-tag <tag>      default <commit12>-catalog (indexer) / <commit12> (publisher)
//   --skip-build           use --image-tag as it is in ECR (no docker)
//   --arch arm64|x86_64    CPU architecture of the Base task (default: the mainnet task's). The image
//                          is built for it and its default tag gets an -arm64 suffix
//   --no-secret-read       do not read the secret value to check its field names (for operators and
//                          agents that must never fetch secret values); ECS then refuses to start a
//                          task whose field is missing, and the circuit breaker rolls it back
//   --catalog <dir>        indexer: catalogue build baked at /catalog (default <repo>/.catalog/build-v2);
//                          its root must equal the Base CauseCatalog's latest root
//   --deployments <dir>    default <repo>/contracts/deployments (8453.json, 8453-live.json)
//   --secret <name>        secret with the Base fields. Indexer default varada/dev/base (the script
//                          grants the indexer execution role read access); publisher default
//                          varada/dev/publisher (already readable by its role)
//   --rpc-field <f>        Base RPC URL field (default baseRpcUrl)
//   --noir-key-field <f>   publisher: Noir decryptor secret key field (default noirDecryptorKey)
//   --keeper-key-field <f> publisher: tally signer field (default keeperPrivateKey)
//   --indexer-url <url>    publisher: the Base indexer's https URL (INDEXER_URL)
//   --live-keeper          publisher: KEEPER_DRY_RUN=false (default true: plan and log only)
//   --edge / --no-edge     target group + ALB rule + CloudFront for the Base service (default: indexer
//                          on, publisher off; the Base keeper needs no inbound traffic)
//   --schema <name>        indexer DATABASE_SCHEMA (default varada_base_<image tag>)
//   --set K=V, --unset K   extra env changes (repeatable)
//   --service-name <n>     default Varada-dev-Indexer-Base / Varada-dev-Publisher-Base
//   --desired-count <n>    default 1
//   --region <r>           default eu-north-1
//   --out <file>           also write the task definition JSON there
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULTS,
  LIVE,
  assertBaseIndexer,
  baseDeploymentConfiguration,
  baseDistributionConfig,
  baseListenerRuleInput,
  baseSchema,
  baseServiceInput,
  baseServiceName,
  baseTargetGroupInput,
  baseTaskDefinition,
  catalogDockerfile,
  dockerPlatform,
  imageRepository,
  readCatalogRoot,
  readRecords,
  secretReadPolicy,
} from "./base-rollout-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = execFileSync("git", ["-C", here, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
// The main checkout (the first worktree) holds the untracked catalogue build.
const mainCheckout = execFileSync("git", ["-C", here, "worktree", "list", "--porcelain"], { encoding: "utf8" })
  .split("\n")[0]
  .replace(/^worktree /, "");

const { positionals, values: v } = parseArgs({
  allowPositionals: true,
  options: {
    "dry-run": { type: "boolean", default: false },
    current: { type: "string" },
    commit: { type: "string", default: "HEAD" },
    "image-tag": { type: "string" },
    "skip-build": { type: "boolean", default: false },
    "no-secret-read": { type: "boolean", default: false },
    arch: { type: "string" },
    catalog: { type: "string" },
    deployments: { type: "string" },
    secret: { type: "string" },
    "rpc-field": { type: "string", default: DEFAULTS.rpcField },
    "noir-key-field": { type: "string", default: DEFAULTS.noirKeyField },
    "keeper-key-field": { type: "string", default: DEFAULTS.keeperKeyField },
    "indexer-url": { type: "string" },
    "live-keeper": { type: "boolean", default: false },
    edge: { type: "boolean" },
    "no-edge": { type: "boolean", default: false },
    schema: { type: "string" },
    set: { type: "string", multiple: true, default: [] },
    unset: { type: "string", multiple: true, default: [] },
    "service-name": { type: "string" },
    "desired-count": { type: "string", default: "1" },
    region: { type: "string", default: LIVE.region },
    "base-rpc": { type: "string", default: process.env.BASE_RPC_URL ?? "https://mainnet.base.org" },
    out: { type: "string" },
    help: { type: "boolean", default: false },
  },
});

const kind = positionals[0];
if (v.help || (kind !== "indexer" && kind !== "publisher")) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 42).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(v.help ? 0 : 2);
}
const dryRun = v["dry-run"];
const edge = v["no-edge"] ? false : (v.edge ?? kind === "indexer");
const region = v.region;
const log = (...a) => console.error(...a);
const fail = (m) => {
  console.error(`error: ${m}`);
  process.exit(1);
};

const commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", `${v.commit}^{commit}`], { encoding: "utf8" }).trim();
const short = commit.slice(0, 12);
if (v.arch && !["arm64", "x86_64"].includes(v.arch)) fail("--arch must be arm64 or x86_64");
const archSuffix = v.arch === "arm64" ? "-arm64" : "";
const imageTag = v["image-tag"] ?? (kind === "indexer" ? `${short}${archSuffix}-catalog` : `${short}${archSuffix}`);
/** The Base task's architecture override (in memory only; the mainnet task definition is untouched). */
function withArch(td) {
  if (!v.arch) return td;
  const t = td.taskDefinition ?? td;
  t.runtimePlatform = { ...(t.runtimePlatform ?? {}), cpuArchitecture: v.arch === "arm64" ? "ARM64" : "X86_64", operatingSystemFamily: "LINUX" };
  return td;
}
const { record, live } = readRecords(resolve(v.deployments ?? join(repoRoot, "contracts/deployments")));
const secretName = v.secret ?? (kind === "indexer" ? DEFAULTS.indexerSecret : DEFAULTS.publisherSecret);
const serviceName = v["service-name"] ?? baseServiceName(kind);
const envSet = Object.fromEntries(
  v.set.map((kv) => {
    const i = kv.indexOf("=");
    if (i <= 0) fail(`--set ${kv}: expected NAME=value`);
    return [kv.slice(0, i), kv.slice(i + 1)];
  }),
);

function transform(current, image, secretArn) {
  return baseTaskDefinition(current, {
    kind,
    record,
    live,
    image,
    secretArn,
    rpcField: v["rpc-field"],
    noirKeyField: v["noir-key-field"],
    keeperKeyField: v["keeper-key-field"],
    schema: v.schema ?? baseSchema(imageTag),
    indexerUrl: v["indexer-url"],
    allowMissingIndexerUrl: dryRun,
    keeperDryRun: !v["live-keeper"],
    set: envSet,
    unset: v.unset,
  });
}

function printReview(r) {
  log(`\nBase ${kind} task definition (family ${r.taskDef.family}):`);
  log(`  set:     ${Object.entries(r.set).map(([k, x]) => `${k}=${x}`).join("\n           ")}`);
  log(`  removed: ${r.removed.join(", ") || "-"}`);
  log(`  kept from mainnet (review): ${r.kept.join(", ") || "-"}`);
  if (kind === "publisher" && !v["indexer-url"]) log("  warn: no --indexer-url; a real run requires it");
  if (kind === "publisher" && !v["live-keeper"]) log("  note: KEEPER_DRY_RUN=true (plans and logs only); re-run with --live-keeper once the logs look right");
}

// ------------------------------------------------------------------ dry run (no AWS, no docker)

if (dryRun) {
  const file = v.current ?? join(here, "fixtures", `${kind}-taskdef.mainnet.example.json`);
  const current = withArch(JSON.parse(readFileSync(file, "utf8")));
  const td = current.taskDefinition ?? current;
  const c = td.containerDefinitions.find((d) => d.name === LIVE[kind].container);
  const repo = imageRepository(c.image);
  const placeholderArn = `arn:aws:secretsmanager:${region}:${LIVE.account}:secret:${secretName}-XXXXXX`;
  const r = transform(current, `${repo}:${imageTag}`, placeholderArn);
  printReview(r);
  const json = JSON.stringify(r.taskDef, null, 2);
  if (v.out) writeFileSync(v.out, `${json}\n`);
  console.log(json);
  log(`\nplan (dry run; from ${v.current ? file : "the bundled example task definition"}):`);
  log(`  1. build ${repo}:${imageTag} from a clean worktree at ${short}${kind === "indexer" ? " (+ catalogue layer at /catalog)" : ""}, smoke-test, push`);
  log(`  2. check secret ${secretName} has fields ${kind === "indexer" ? v["rpc-field"] : [v["rpc-field"], v["noir-key-field"], v["keeper-key-field"]].join(", ")}`);
  if (kind === "indexer") log(`  3. grant the execution role read access to ${secretName} (inline policy VaradaBaseSecretRead)`);
  log(`  4. register-task-definition (family ${r.taskDef.family}); the mainnet family is untouched`);
  if (edge) log(`  5. target group varada-${kind}-base, ALB rule (priority >= ${DEFAULTS.rulePriority}, header ${DEFAULTS.originHeader}), CloudFront distribution`);
  log(`  6. ${serviceName} in ${LIVE[kind].cluster}: create (first time) or update-service; mainnet ${LIVE[kind].service} is untouched`);
  process.exit(0);
}

// ------------------------------------------------------------------ real run

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) {
    if (opts.allowFail) return null;
    fail(`${cmd} ${args.slice(0, 3).join(" ")} … failed:\n${(r.stderr || r.stdout || "").slice(0, 2000)}`);
  }
  return r.stdout;
}
const aws = (args, opts) => {
  const out = sh("aws", [...args, "--region", region, "--output", "json"], opts);
  return out == null ? null : out.trim() ? JSON.parse(out) : {};
};
const tmp = mkdtempSync(join(tmpdir(), `varada-base-${kind}-`));
const jsonArg = (name, obj) => {
  const p = join(tmp, name);
  writeFileSync(p, JSON.stringify(obj, null, 2), { mode: 0o600 });
  return `file://${p}`;
};

// 0. Preflight
const who = aws(["sts", "get-caller-identity"]);
if (who.Account !== LIVE.account) fail(`AWS account is ${who.Account}, expected ${LIVE.account} (run aws login for the Varada account)`);
log(`aws: ${who.Arn} in ${region}`);

// 1. The live mainnet service and its task definition
const mainSvc = aws(["ecs", "describe-services", "--cluster", LIVE[kind].cluster, "--services", LIVE[kind].service]).services?.[0];
if (!mainSvc || mainSvc.status !== "ACTIVE") fail(`mainnet ${kind} service not found`);
const current = aws(["ecs", "describe-task-definition", "--task-definition", mainSvc.taskDefinition, "--include", "TAGS"]);
writeFileSync(join(tmp, "mainnet-taskdef.json"), JSON.stringify(current, null, 2));
log(`mainnet task definition: ${mainSvc.taskDefinition} (saved to ${tmp}/mainnet-taskdef.json)`);
withArch(current);
const container = current.taskDefinition.containerDefinitions.find((d) => d.name === LIVE[kind].container);
const repo = imageRepository(container.image);
const image = `${repo}:${imageTag}`;
const registry = repo.split("/")[0];
const repoName = repo.slice(registry.length + 1);

// 2. Image
const existing = aws(["ecr", "describe-images", "--repository-name", repoName, "--image-ids", `imageTag=${imageTag}`], { allowFail: true });
if (existing?.imageDetails?.length) {
  log(`image ${image} already in ECR (tags are immutable): not rebuilding`);
} else if (v["skip-build"]) {
  fail(`--skip-build but ${image} is not in ECR`);
} else {
  await buildAndPush();
}

async function buildAndPush() {
  const platform = dockerPlatform(current);
  const wt = join(tmp, "src");
  sh("git", ["-C", repoRoot, "worktree", "add", "--detach", "-q", wt, commit]);
  try {
    const baseImage = `${repo}:${short}`;
    log(`docker build ${baseImage} (${platform}) from ${short}`);
    const b = spawnSync("docker", ["build", "--provenance=false", "--sbom=false", "--platform", platform, "-f", `services/${kind}/Dockerfile`, "-t", baseImage, "."], { cwd: wt, stdio: "inherit" });
    if (b.status !== 0) fail("docker build failed");
    if (kind === "indexer") {
      const catalog = resolve(v.catalog ?? join(mainCheckout, ".catalog/build-v2"));
      const cat = JSON.parse(readFileSync(join(catalog, "catalog.json"), "utf8"));
      const onChain = await readCatalogRoot(v["base-rpc"], record.causeCatalog);
      if (cat.root.toLowerCase() !== onChain.toLowerCase()) fail(`catalogue ${catalog} root ${cat.root} differs from the Base CauseCatalog latest root ${onChain}`);
      log(`catalogue root ${cat.root} matches the Base CauseCatalog`);
      const ctx = join(tmp, "catimg");
      mkdirSync(ctx);
      writeFileSync(join(ctx, "Dockerfile"), catalogDockerfile(baseImage));
      cpSync(catalog, join(ctx, "catalog"), { recursive: true });
      const c = spawnSync("docker", ["build", "--provenance=false", "--sbom=false", "--platform", platform, "-t", image, "."], { cwd: ctx, stdio: "inherit" });
      if (c.status !== 0) fail("catalogue layer build failed");
      const baked = JSON.parse(sh("docker", ["run", "--rm", "--platform", platform, "--entrypoint", "cat", image, "/catalog/catalog.json"]));
      if (baked.root !== cat.root) fail("smoke test: /catalog/catalog.json in the image has another root");
      log("smoke test: /catalog baked with the expected root");
    } else {
      if (image !== baseImage) sh("docker", ["tag", baseImage, image]);
      smokeTestPublisher(image, platform);
    }
    const pw = sh("aws", ["ecr", "get-login-password", "--region", region]);
    sh("docker", ["login", "--username", "AWS", "--password-stdin", registry], { input: pw });
    for (const t of new Set([baseImage, image])) {
      const tag = t.slice(t.lastIndexOf(":") + 1);
      // Tags are immutable: one already in ECR (an earlier run, another chain's build) stays as is.
      if (aws(["ecr", "describe-images", "--repository-name", repoName, "--image-ids", `imageTag=${tag}`], { allowFail: true })?.imageDetails?.length) {
        log(`${t} already in ECR: not pushed again`);
        continue;
      }
      const p = spawnSync("docker", ["push", t], { stdio: "inherit" });
      if (p.status !== 0) fail(`docker push ${t} failed`);
    }
  } finally {
    sh("git", ["-C", repoRoot, "worktree", "remove", "--force", wt], { allowFail: true });
  }
}

function smokeTestPublisher(img, platform) {
  const name = `varada-base-smoke-${process.pid}`;
  sh("docker", ["run", "-d", "--rm", "--platform", platform, "--name", name, "-p", "127.0.0.1::42070", "-e", "PORT=42070", "-e", "KEEPER_ENABLED=false", "-e", "ARKIV_ENABLED=false", "-e", `CHAIN_ID=8453`, img]);
  try {
    const port = sh("docker", ["port", name, "42070/tcp"]).trim().split(":").pop();
    for (let i = 0; i < 30; i++) {
      const ok = spawnSync("curl", ["-sf", "-m", "2", `http://127.0.0.1:${port}/health`]).status === 0;
      if (ok) return log("smoke test: publisher /health answers");
      spawnSync("sleep", ["1"]);
    }
    log(sh("docker", ["logs", name], { allowFail: true }) ?? "");
    fail("smoke test: the publisher image did not answer /health within 30 s (see the logs above)");
  } finally {
    sh("docker", ["rm", "-f", name], { allowFail: true });
  }
}

// 3. Secrets: the fields must exist before a task references them (ECS will not start the task
// otherwise). Values are parsed in memory to list the keys and never printed.
const secret = aws(["secretsmanager", "describe-secret", "--secret-id", secretName], { allowFail: true });
if (!secret?.ARN) fail(`secret ${secretName} not found; create it first (docs/DEPLOYMENT.md, "Base production", step 2)`);
if (v["no-secret-read"]) {
  log(`secret ${secretName}: field names not checked (--no-secret-read)`);
} else {
  const raw = aws(["secretsmanager", "get-secret-value", "--secret-id", secret.ARN, "--query", "SecretString"]);
  let keys = [];
  try {
    keys = Object.keys(JSON.parse(raw));
  } catch {
    fail(`secret ${secretName} is not a JSON object`);
  }
  const need = kind === "indexer" ? [v["rpc-field"]] : [v["rpc-field"], v["noir-key-field"], v["keeper-key-field"]];
  const missing = need.filter((k) => !keys.includes(k));
  if (missing.length) fail(`secret ${secretName} lacks the field(s) ${missing.join(", ")}`);
  log(`secret ${secretName}: fields ${need.join(", ")} present`);
}
// The indexer always reads a secret its role has no access to yet; the publisher only when --secret
// names one other than its own (e.g. a Base-only secret with a separate Base keeper signer).
if (kind === "indexer" || v.secret) {
  const role = current.taskDefinition.executionRoleArn.split("/").pop();
  aws(["iam", "put-role-policy", "--role-name", role, "--policy-name", "VaradaBaseSecretRead", "--policy-document", jsonArg("policy.json", secretReadPolicy(secret.ARN))]);
  log(`execution role ${role}: may read ${secretName}`);
}

// 4. Register
if (kind === "publisher" && !v["indexer-url"]) fail("--indexer-url (the Base indexer's https URL) is required");
if (kind === "publisher") {
  try {
    await assertBaseIndexer(v["indexer-url"]);
  } catch (e) {
    fail(e.message);
  }
  log(`indexer ${v["indexer-url"]}: serves chain 8453`);
}
const baseSvc = aws(["ecs", "describe-services", "--cluster", LIVE[kind].cluster, "--services", serviceName]).services?.find((s) => s.status === "ACTIVE");
const r = transform(current, image, secret.ARN);
if (kind === "indexer" && baseSvc && !v.schema) {
  // Ponder refuses a schema another build (or the still-running task) holds: an env-only change or
  // a re-run at the same image would crash-loop. Name a fresh one explicitly.
  const running = aws(["ecs", "describe-task-definition", "--task-definition", baseSvc.taskDefinition]).taskDefinition;
  const schemaNow = running.containerDefinitions.find((d) => d.name === LIVE[kind].container)?.environment?.find((e) => e.name === "DATABASE_SCHEMA")?.value;
  if (schemaNow === r.set.DATABASE_SCHEMA) fail(`the running Base indexer already uses schema ${schemaNow}; pass --schema <new name> (e.g. ${schemaNow}_2) for a re-run at the same image`);
}
printReview(r);
if (v.out) writeFileSync(v.out, `${JSON.stringify(r.taskDef, null, 2)}\n`);
const registered = aws(["ecs", "register-task-definition", "--cli-input-json", jsonArg("taskdef.json", r.taskDef)]).taskDefinition;
log(`registered ${registered.taskDefinitionArn}`);

// 5. Edge
let targetGroupArn;
let edgeUrl;
const port = container.portMappings?.[0]?.containerPort;
if (edge) ({ targetGroupArn, edgeUrl } = ensureEdge());

function ensureEdge() {
  const mainTgArn = mainSvc.loadBalancers?.[0]?.targetGroupArn;
  if (!mainTgArn) fail(`mainnet ${kind} service has no load balancer to share`);
  const mainTg = aws(["elbv2", "describe-target-groups", "--target-group-arns", mainTgArn]).TargetGroups[0];
  const lbArn = mainTg.LoadBalancerArns[0];
  const lb = aws(["elbv2", "describe-load-balancers", "--load-balancer-arns", lbArn]).LoadBalancers[0];
  const listeners = aws(["elbv2", "describe-listeners", "--load-balancer-arn", lbArn]).Listeners;
  const listener = listeners.find((l) => l.Port === 80) ?? listeners[0];
  const tgInput = baseTargetGroupInput(mainTg, { kind });
  let tg = aws(["elbv2", "describe-target-groups", "--names", tgInput.Name], { allowFail: true })?.TargetGroups?.[0];
  if (!tg) {
    tg = aws(["elbv2", "create-target-group", "--cli-input-json", jsonArg("tg.json", tgInput)]).TargetGroups[0];
    aws(["elbv2", "modify-target-group-attributes", "--target-group-arn", tg.TargetGroupArn, "--attributes", "Key=deregistration_delay.timeout_seconds,Value=30"]);
    log(`target group ${tg.TargetGroupName} created`);
  } else log(`target group ${tg.TargetGroupName} exists`);
  const rules = aws(["elbv2", "describe-rules", "--listener-arn", listener.ListenerArn]).Rules;
  let rule = rules.find((x) => x.Actions?.some((a) => a.TargetGroupArn === tg.TargetGroupArn));
  let token = rule?.Conditions?.find((c) => c.Field === "http-header")?.HttpHeaderConfig?.Values?.[0];
  if (!rule) {
    token = randomBytes(24).toString("hex");
    const used = new Set(rules.map((x) => Number(x.Priority)).filter(Number.isFinite));
    let priority = DEFAULTS.rulePriority;
    while (used.has(priority)) priority++;
    rule = aws(["elbv2", "create-rule", "--cli-input-json", jsonArg("rule.json", baseListenerRuleInput({ listenerArn: listener.ListenerArn, targetGroupArn: tg.TargetGroupArn, token, priority }))]).Rules[0];
    log(`listener rule ${rule.Priority} created (header ${DEFAULTS.originHeader})`);
  } else log(`listener rule ${rule.Priority} exists`);
  const comment = `Varada Base (8453) ${kind} API`;
  const dists = aws(["cloudfront", "list-distributions"]).DistributionList?.Items ?? [];
  let dist = dists.find((d) => d.Comment === comment);
  if (!dist) {
    const mainDist = dists.find((d) => d.Origins?.Items?.some((o) => o.DomainName === lb.DNSName));
    const mainnetConfig = mainDist ? aws(["cloudfront", "get-distribution-config", "--id", mainDist.Id]).DistributionConfig : undefined;
    const cfg = baseDistributionConfig({ kind, albDnsName: lb.DNSName, token, callerReference: `varada-base-${kind}-${Date.now()}`, mainnetConfig });
    dist = aws(["cloudfront", "create-distribution", "--distribution-config", jsonArg("dist.json", cfg)]).Distribution;
    log(`CloudFront ${dist.Id} created (${mainnetConfig ? "copied from the mainnet distribution" : "template"}); it takes a few minutes to deploy`);
  } else log(`CloudFront ${dist.Id} exists`);
  return { targetGroupArn: tg.TargetGroupArn, edgeUrl: `https://${dist.DomainName}` };
}

// 6. Service
if (baseSvc) {
  const dc = baseDeploymentConfiguration(baseSvc.deploymentConfiguration);
  aws(["ecs", "update-service", "--cluster", LIVE[kind].cluster, "--service", serviceName, "--task-definition", registered.taskDefinitionArn, "--deployment-configuration", JSON.stringify(dc)]);
  log(`updated ${serviceName} -> ${registered.taskDefinitionArn}`);
} else {
  const input = baseServiceInput(mainSvc, { kind, serviceName, taskDefinition: registered.taskDefinitionArn, targetGroupArn, containerPort: port, desiredCount: Number(v["desired-count"]) });
  aws(["ecs", "create-service", "--cli-input-json", jsonArg("service.json", input)]);
  log(`created ${serviceName} in ${LIVE[kind].cluster}`);
}

console.log(JSON.stringify({ kind, service: serviceName, taskDefinition: registered.taskDefinitionArn, image, url: edgeUrl ?? null, schema: kind === "indexer" ? r.set.DATABASE_SCHEMA : undefined }, null, 2));
log(`\nwatch: aws ecs describe-services --region ${region} --cluster ${LIVE[kind].cluster} --services ${serviceName} --query 'services[0].deployments'`);
if (kind === "indexer" && edgeUrl) log(`ready when: curl -fsS ${edgeUrl}/ready   (backfill from block ${record.deployBlock}); then release the site with INDEXER_URLS=${edgeUrl}`);
log(`rollback: aws ecs update-service --region ${region} --cluster ${LIVE[kind].cluster} --service ${serviceName} --task-definition <previous ${r.taskDef.family} revision>   (or --desired-count 0)`);
if (existsSync(tmp)) log(`inputs kept in ${tmp}`);
