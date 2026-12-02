// node --test infra/scripts   (no AWS, docker or network)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertBaseIndexer,
  baseDeploymentConfiguration,
  baseDistributionConfig,
  baseListenerRuleInput,
  baseSchema,
  baseServiceInput,
  baseTargetGroupInput,
  baseTaskDefinition,
  catalogDockerfile,
  dockerPlatform,
  imageRepository,
  readCatalogRoot,
  readRecords,
  secretRef,
} from "./base-rollout-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const deployments = join(here, "../../contracts/deployments");
const { record, live } = readRecords(deployments);
const fixture = (k) => JSON.parse(readFileSync(join(here, "fixtures", `${k}-taskdef.mainnet.example.json`), "utf8"));
const ARN = "arn:aws:secretsmanager:eu-north-1:614091683970:secret:varada/dev/base-AbC123";
const PUB_ARN = "arn:aws:secretsmanager:eu-north-1:614091683970:secret:varada/dev/publisher-Pb5678";
const envOf = (td) => Object.fromEntries(td.containerDefinitions[0].environment.map((e) => [e.name, e.value]));
const secretsOf = (td) => Object.fromEntries(td.containerDefinitions[0].secrets.map((e) => [e.name, e.valueFrom]));

test("indexer: Base addresses, fresh schema, Base RPC secret, mainnet values gone", () => {
  const image = "614091683970.dkr.ecr.eu-north-1.amazonaws.com/varada-dev-indexer:abc123def456-catalog";
  const r = baseTaskDefinition(fixture("indexer"), { kind: "indexer", record, live, image, secretArn: ARN, schema: baseSchema("abc123def456-catalog") });
  const td = r.taskDef;
  assert.equal(td.family, "VaradadevIndexerTaskDef1A2B3C4D-base");
  for (const f of ["taskDefinitionArn", "revision", "status", "requiresAttributes", "compatibilities", "registeredAt", "registeredBy"]) {
    assert.equal(f in td, false, `${f} must be stripped`);
  }
  assert.equal(td.containerDefinitions[0].image, image);
  const env = envOf(td);
  assert.equal(env.CHAIN_ID, "8453");
  assert.equal(env.START_BLOCK, "57393212");
  assert.equal(env.FACTORY_ADDRESS, "0x1d4615499863aBb668db5996BFAD0665a2F735b0");
  assert.equal(env.VOTING_SCHEME_ADDRESS, "0x3371fD6226D48FdD7DC7fa51849386e9933861fF");
  assert.equal(env.EPOCH_GOVERNOR_ADDRESS, "0x6c90abE8c1487c80d0FaF16305Be3589c358Aea6");
  assert.equal(env.ROTATION_GOVERNOR_ADDRESS, "0x1dD9Ab1D7A989C49310ACFbe08b0FA33AF9967b5");
  assert.equal(env.CAUSE_CATALOG_ADDRESS, "0xb5fc600147f2228Df7153Fe7feb46685Dd69fD7d");
  assert.equal(env.DATABASE_SCHEMA, "varada_base_abc123def456_catalog");
  assert.equal(env.CATALOG_SOURCE, "/catalog", "the baked catalogue path is kept");
  assert.equal("ENDAOMENT_START_BLOCK" in env, false, "a mainnet block number must not reach Base");
  assert.ok(!Object.values(env).includes("26359850"));
  const sec = secretsOf(td);
  assert.equal(sec.PONDER_RPC_URL_8453, `${ARN}:baseRpcUrl::`);
  // ETH_RPC_URL stays the mainnet task's Ethereum RPC: the Base indexer resolves ENS names through it.
  assert.equal(sec.ETH_RPC_URL, "arn:aws:secretsmanager:eu-north-1:614091683970:secret:varada/dev/rpc-Rp1234");
  assert.match(sec.DATABASE_PASSWORD, /VaradadevDataDbSecret/, "database secrets are shared");
  assert.equal(td.containerDefinitions[0].logConfiguration.options["awslogs-stream-prefix"], "indexer-base");
  assert.deepEqual(td.tags, [{ key: "varada:chain", value: "8453" }]);
  assert.ok(!r.removed.includes("ETH_RPC_URL (secret)"));
  assert.ok(r.kept.includes("ETH_RPC_URL (secret)"));
  assert.ok(r.kept.includes("CORS_ALLOWED_ORIGINS"));
  // The input is not modified.
  assert.equal(fixture("indexer").taskDefinition.containerDefinitions[0].environment.find((e) => e.name === "START_BLOCK").value, "26359850");
});

test("indexer: refuses a missing schema and a non-Base record", () => {
  const base = { kind: "indexer", record, live, image: "x/y:z", secretArn: ARN };
  assert.throws(() => baseTaskDefinition(fixture("indexer"), base), /schema is required/);
  const eth = readRecords(deployments, 1);
  assert.throws(() => baseTaskDefinition(fixture("indexer"), { ...base, schema: "s", record: eth.record, live: eth.live }), /chainId is 1|Noir field/);
  const { tallyVerifier: _t, ...noNoir } = record;
  assert.throws(() => baseTaskDefinition(fixture("indexer"), { ...base, schema: "s", record: noNoir }), /Noir field tallyVerifier/);
});

test("publisher: keeper on Base with the Noir key, no Zama, single-writer features off", () => {
  const r = baseTaskDefinition(fixture("publisher"), {
    kind: "publisher",
    record,
    live,
    image: "614091683970.dkr.ecr.eu-north-1.amazonaws.com/varada-dev-publisher:abc",
    secretArn: PUB_ARN,
    indexerUrl: "https://base-indexer.example.net/",
  });
  const env = envOf(r.taskDef);
  const sec = secretsOf(r.taskDef);
  assert.equal(env.CHAIN_ID, "8453");
  assert.equal(env.INDEXER_URL, "https://base-indexer.example.net");
  assert.equal(env.VOTING_SCHEME_ADDRESS, "0x3371fD6226D48FdD7DC7fa51849386e9933861fF");
  assert.equal(env.FEE_VAULT_ADDRESS, "0xa7b1aD2bDf77933A7Ad4b47c24F35d14f7646f89");
  assert.equal(env.DONATION_DISTRIBUTOR_ADDRESS, "0x5B24531Db75E1cc630CFFdFc64b9A437fEdAD7b0");
  assert.equal(env.FACTORY_DEPLOY_BLOCK, "57393212");
  assert.equal(env.KEEPER_ENABLED, "true");
  assert.equal(env.KEEPER_DRY_RUN, "true", "a first rollout only plans");
  assert.equal(env.ARKIV_ENABLED, "false");
  assert.equal(env.X402_FACILITATOR_ENABLED, "false");
  // 45-minute epochs: a 12-hour lookback (past tallyGrace and settleGrace) and a higher tx cap.
  assert.equal(env.KEEPER_LOOKBACK_EPOCHS, "16");
  assert.equal(env.KEEPER_MAX_TX_PER_RUN, "60");
  assert.equal(env.KEEPER_INTERVAL_SECONDS, "120");
  assert.equal(env.KEEPER_IDLE_EPOCHS, "8");
  assert.equal(Object.keys(env).some((k) => k.startsWith("ZAMA_")), false);
  assert.equal(Object.keys(sec).some((k) => k.startsWith("ZAMA_")), false);
  assert.equal(sec.NOIR_DECRYPTOR_KEY, `${PUB_ARN}:noirDecryptorKey::`);
  assert.equal(sec.BASE_RPC_URL, `${PUB_ARN}:baseRpcUrl::`);
  assert.equal(sec.ETH_RPC_URL, `${PUB_ARN}:ethRpcUrl::`, "ETH_RPC_URL stays an Ethereum RPC");
  assert.equal(sec.KEEPER_PRIVATE_KEY, `${PUB_ARN}:keeperPrivateKey::`);
  assert.equal(sec.SWARM_BATCH_ID, `${PUB_ARN}:swarmBatchId::`, "upload settings are kept");
  const liveKeeper = baseTaskDefinition(fixture("publisher"), {
    kind: "publisher", record, live, image: "a/b:c", secretArn: PUB_ARN, indexerUrl: "https://i.example.net",
    keeperDryRun: false, keeperKeyField: "baseKeeperPrivateKey", set: { KEEPER_INTERVAL_SECONDS: "120" },
  });
  assert.equal(envOf(liveKeeper.taskDef).KEEPER_DRY_RUN, "false");
  assert.equal(envOf(liveKeeper.taskDef).KEEPER_INTERVAL_SECONDS, "120");
  assert.equal(secretsOf(liveKeeper.taskDef).KEEPER_PRIVATE_KEY, `${PUB_ARN}:baseKeeperPrivateKey::`);
  assert.throws(() => baseTaskDefinition(fixture("publisher"), { kind: "publisher", record, live, image: "a/b:c", secretArn: PUB_ARN }), /indexerUrl/);
  assert.throws(() => baseTaskDefinition(fixture("publisher"), { kind: "publisher", record, live, image: "a/b:c", secretArn: PUB_ARN, indexerUrl: "http://i" }), /https/);
});

test("helpers", () => {
  assert.equal(imageRepository("1.dkr.ecr.r.amazonaws.com/varada-dev-indexer:416f768-catalog"), "1.dkr.ecr.r.amazonaws.com/varada-dev-indexer");
  assert.equal(imageRepository("localhost:5000/x@sha256:ab"), "localhost:5000/x");
  assert.equal(baseSchema("416F768-catalog"), "varada_base_416f768_catalog");
  assert.throws(() => secretRef("varada/dev/base", "f"), /not a secret ARN/);
  assert.equal(dockerPlatform(fixture("indexer")), "linux/amd64");
  assert.equal(dockerPlatform({ runtimePlatform: { cpuArchitecture: "ARM64" } }), "linux/arm64");
  assert.match(catalogDockerfile("repo:tag"), /^FROM repo:tag\nCOPY --chown=node:node catalog \/catalog\nENV CATALOG_SOURCE=\/catalog\n$/);
});

test("service, target group, rule and distribution inputs", () => {
  const mainSvc = {
    clusterArn: "arn:aws:ecs:eu-north-1:614091683970:cluster/C",
    networkConfiguration: { awsvpcConfiguration: { subnets: ["s1"], securityGroups: ["sg1"], assignPublicIp: "ENABLED" } },
    deploymentConfiguration: { minimumHealthyPercent: 100, maximumPercent: 200, deploymentCircuitBreaker: { enable: true, rollback: true } },
    launchType: "FARGATE",
    platformVersion: "LATEST",
    healthCheckGracePeriodSeconds: 3600,
  };
  const s = baseServiceInput(mainSvc, { kind: "indexer", taskDefinition: "td:1", targetGroupArn: "tg", containerPort: 42069 });
  assert.equal(s.serviceName, "Varada-dev-Indexer-Base");
  assert.deepEqual(s.loadBalancers, [{ targetGroupArn: "tg", containerName: "indexer", containerPort: 42069 }]);
  assert.equal(s.healthCheckGracePeriodSeconds, 3600);
  assert.deepEqual(s.networkConfiguration, mainSvc.networkConfiguration);
  const p = baseServiceInput({ ...mainSvc, capacityProviderStrategy: [{ capacityProvider: "FARGATE_SPOT", weight: 1 }] }, { kind: "publisher", taskDefinition: "td:2" });
  assert.equal(p.serviceName, "Varada-dev-Publisher-Base");
  assert.equal("loadBalancers" in p, false, "the Base keeper takes no inbound traffic by default");
  assert.equal("launchType" in p, false);
  const tg = baseTargetGroupInput({ Protocol: "HTTP", Port: 42069, VpcId: "vpc-1", TargetType: "ip", HealthCheckPath: "/ready", Matcher: { HttpCode: "200" } }, { kind: "indexer" });
  assert.equal(tg.Name, "varada-indexer-base");
  assert.equal(tg.HealthCheckPath, "/ready");
  const token = "ab".repeat(24);
  const rule = baseListenerRuleInput({ listenerArn: "l", targetGroupArn: "tg", token, priority: 11 });
  assert.equal(rule.Conditions[0].HttpHeaderConfig.HttpHeaderName, "X-Varada-Origin");
  assert.throws(() => baseListenerRuleInput({ listenerArn: "l", targetGroupArn: "tg", token: "short" }), /origin token/);
  const fresh = baseDistributionConfig({ kind: "indexer", albDnsName: "alb.example", token, callerReference: "r" });
  assert.equal(fresh.Origins.Items[0].CustomHeaders.Items[0].HeaderValue, token);
  assert.equal(fresh.DefaultCacheBehavior.ViewerProtocolPolicy, "https-only");
  assert.deepEqual(fresh.DefaultCacheBehavior.AllowedMethods.Items, ["GET", "HEAD", "OPTIONS"]);
  const copied = baseDistributionConfig({
    kind: "indexer", albDnsName: "alb.example", token, callerReference: "r2",
    mainnetConfig: { ...fresh, CallerReference: "old", Comment: "Varada dev indexer API", Origins: { Quantity: 1, Items: [{ ...fresh.Origins.Items[0], Id: "main", CustomHeaders: { Quantity: 1, Items: [{ HeaderName: "X-Varada-Origin", HeaderValue: "mainnet-token" }] } }] } },
  });
  assert.equal(copied.CallerReference, "r2");
  assert.equal(copied.Origins.Items[0].CustomHeaders.Items.length, 1);
  assert.equal(copied.Origins.Items[0].CustomHeaders.Items[0].HeaderValue, token, "the mainnet token is never reused");
  assert.equal(copied.DefaultCacheBehavior.TargetOriginId, "varada-indexer-base");
});

test("readCatalogRoot asks latestVersion then rootOf(version)", async () => {
  const calls = [];
  const fake = async (_url, init) => {
    const { params } = JSON.parse(init.body);
    calls.push(params[0].data);
    const result = calls.length === 1 ? `0x${"0".repeat(63)}1` : `0x${"c7".repeat(32)}`;
    return { json: async () => ({ result }) };
  };
  assert.equal(await readCatalogRoot("http://rpc", record.causeCatalog, fake), `0x${"c7".repeat(32)}`);
  assert.deepEqual(calls, ["0xc07f47d4", `0x64257a8f${"0".repeat(63)}1`]);
});

test("CLI --dry-run prints a registrable task definition without AWS", () => {
  // PATH without aws or docker proves the dry run never calls them.
  const env = { ...process.env, PATH: dirname(process.execPath) + ":/usr/bin:/bin" };
  const out = execFileSync(process.execPath, [join(here, "base-rollout.mjs"), "indexer", "--dry-run", "--image-tag", "t1-catalog"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const td = JSON.parse(out);
  assert.equal(td.family, "VaradadevIndexerTaskDef1A2B3C4D-base");
  assert.equal(envOf(td).DATABASE_SCHEMA, "varada_base_t1_catalog");
  const pub = JSON.parse(
    execFileSync(process.execPath, [join(here, "base-rollout.mjs"), "publisher", "--dry-run", "--indexer-url", "https://i.example.net", "--live-keeper"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  );
  assert.equal(envOf(pub).KEEPER_DRY_RUN, "false");
  assert.equal(envOf(pub).INDEXER_URL, "https://i.example.net");
});

test("live Base catalogue root (BASE_RPC_URL set)", { skip: !process.env.BASE_RPC_URL }, async () => {
  const root = await readCatalogRoot(process.env.BASE_RPC_URL, record.causeCatalog);
  assert.equal(root, "0xc7c13b79c3b73bf27b6011f53792f2b3bb4c5c63a7c06fd52c0771d346d81e91");
});

test("Base services run one task at a time; the circuit breaker is kept", () => {
  const dc = baseDeploymentConfiguration({ maximumPercent: 200, minimumHealthyPercent: 100, deploymentCircuitBreaker: { enable: true, rollback: true } });
  assert.deepEqual(dc, { maximumPercent: 100, minimumHealthyPercent: 0, deploymentCircuitBreaker: { enable: true, rollback: true } });
  assert.deepEqual(baseDeploymentConfiguration(undefined), { maximumPercent: 100, minimumHealthyPercent: 0 });
});

test("assertBaseIndexer accepts only an indexer that serves 8453", async () => {
  const reply = (status, body) => async (url) => {
    assert.equal(url, "https://idx.example/api/chain");
    return { ok: status === 200, status, json: async () => body };
  };
  await assertBaseIndexer("https://idx.example/", reply(200, { chainId: 8453 }));
  await assert.rejects(assertBaseIndexer("https://idx.example", reply(200, { chainId: 1 })), /serves chain 1/);
  await assert.rejects(assertBaseIndexer("https://idx.example", reply(404, {})), /not a Base indexer/);
});
