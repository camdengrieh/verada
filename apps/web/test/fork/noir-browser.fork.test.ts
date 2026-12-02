// @vitest-environment node
/**
 * Base ballots end to end: the production static build's ballot worker, in headless Chrome, builds
 * (and proves) Noir ballots that the deployed NoirVotingScheme on a local anvil fork of Base
 * accepts, and a TEST key decrypts them back to the choices. The app's own `noirVoteAdapter`
 * drives it: it reads the poll id and pinned key from the fork, checks the poll id, and hands the
 * job to the worker in the page. The site is served under /bzz/<ref>/, so the worker's lazy chunks
 * (noir_js, bb.js) and the static circuit and SRS files resolve relative to the bundle.
 *
 * Fork only: a fresh TEST key is installed as the scheme's default by impersonating the owner, and
 * a stand-in governor (anvil_setCode) opens the poll and authorizes ballots. Nothing touches a live
 * chain. Run with:
 *   anvil --fork-url https://mainnet.base.org --port 8546 &
 *   NEXT_PUBLIC_CHAIN_ID=8453 pnpm --filter @varada/web build
 *   BASE_FORK_RPC_URL=http://127.0.0.1:8546 pnpm --filter @varada/web exec vitest run test/fork/noir-browser.fork.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createTestClient, createWalletClient, getAddress, http, parseEther, type Address, type Hex, type PublicClient } from "viem";
import { base } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getChainConfig } from "@varada/sdk";
import { decodeNoirBallot, decryptChoice, noirKeygen, readNoirBallots, readNoirPoll } from "@varada/sdk/noir";
import { noirVotingSchemeAbi } from "@varada/sdk/abis";
import { noirTrustOf, noirVoteAdapter, schemeContractFor } from "@/lib/vote-adapter";
import type { NoirBallotJob, NoirBallotResult } from "@/lib/noir/ballot-builder";
import { BALLOT_SRS_POINTS } from "@/lib/noir/ballot-protocol";

const RPC = process.env.BASE_FORK_RPC_URL;
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT = fileURLToPath(new URL("../../out", import.meta.url));
const chunks = existsSync(`${OUT}/_next/static/chunks`) ? readdirSync(`${OUT}/_next/static/chunks`) : [];
const WORKER_CHUNK = chunks.find((f) => /^varada-ballot\.[0-9a-f]+\.js$/.test(f));
const enabled = Boolean(RPC && WORKER_CHUNK && existsSync(CHROME));

const cfg = getChainConfig(8453);
const SCHEME = cfg.deployment.votingScheme;
const OWNER = getAddress("0x86Ee4f0aB954D101B408Ac8791402679d9E2ffDE");
/** Stand-in governor: any call (authorizeBallot included) returns `(voter & 0xffff) + 1`. */
const GOVERNOR = getAddress("0x5c4e3e00000000000000000000000000000000a2");
const GOVERNOR_CODE: Hex = "0x60443561ffff1660010160005260206000f3";
const TOKEN = getAddress("0x5c4e3e00000000000000000000000000000000b2");
const PORT = 8093;
const PREFIX = `/bzz/${"ab".repeat(32)}`;
const SITE = `http://127.0.0.1:${PORT}${PREFIX}/`;

const transport = http(RPC ?? "http://127.0.0.1:8546", { timeout: 120_000 });
const pub = createPublicClient({ chain: base, transport }) as PublicClient;
const testClient = createTestClient({ chain: base, mode: "anvil", transport });
const wallet = createWalletClient({ chain: base, transport });

async function as(account: Address, send: () => Promise<Hex>): Promise<Hex> {
  await testClient.impersonateAccount({ address: account });
  await testClient.setBalance({ address: account, value: parseEther("1") });
  const hash = await send();
  const r = await pub.waitForTransactionReceipt({ hash });
  await testClient.stopImpersonatingAccount({ address: account });
  if (r.status !== "success") throw new Error(`tx ${hash} reverted`);
  return hash;
}

const write = (account: Address, functionName: string, args: readonly unknown[]) =>
  as(account, () => wallet.writeContract({ account, address: SCHEME, abi: noirVotingSchemeAbi, functionName, args, chain: base } as Parameters<typeof wallet.writeContract>[0]));

describe.skipIf(!enabled)("Noir ballots from the static build in Chrome, accepted on a Base fork", () => {
  const key = noirKeygen(); // TEST key, fork only
  let server: ChildProcess;
  let browser: import("playwright-core").Browser;
  let page: import("playwright-core").Page;
  let fromBlock: bigint;
  const scope = BigInt(Date.now());
  const optionCount = 8;
  const consoleLines: string[] = [];
  const requests: string[] = [];

  beforeAll(async () => {
    expect(await pub.getChainId()).toBe(8453);
    // Local blocks only: a log query reaching the forked range goes upstream (and public Base RPCs rate-limit it).
    fromBlock = (await pub.getBlockNumber()) + 1n;
    const keyCount = await pub.readContract({ address: SCHEME, abi: noirVotingSchemeAbi, functionName: "keyCount" });
    await write(OWNER, "addKey", [key.pk.x, key.pk.y, `0x${"00".repeat(31)}02`]);
    await write(OWNER, "setDefaultKey", [keyCount + 1]);
    await write(OWNER, "setGovernor", [GOVERNOR, true]);
    await testClient.setCode({ address: GOVERNOR, bytecode: GOVERNOR_CODE });
    await write(GOVERNOR, "open", [TOKEN, scope, optionCount]);

    server = spawn(process.execPath, [fileURLToPath(new URL("../../scripts/serve-static.mjs", import.meta.url)), String(PORT), PREFIX], { stdio: "ignore" });
    for (let i = 0; i < 50; i++) {
      const ok = await fetch(`${SITE}noir/ballot.json`).then((r) => r.ok, () => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
    page = await browser.newPage();
    page.on("console", (m) => consoleLines.push(m.text()));
    page.on("request", (r) => requests.push(r.url()));
    // A same-origin document that does not boot the app, so every request seen is the worker's.
    await page.goto(`${SITE}noir/ballot.json`, { waitUntil: "load" });
  }, 600_000);

  afterAll(async () => {
    await browser?.close();
    server?.kill();
  });

  /** The page side of `workerBallotBuilder`, for a job built in Node: one worker, as the app runs it. */
  const browserBuild = async (job: NoirBallotJob): Promise<NoirBallotResult & { wallMs: number }> => {
    const r = await page.evaluate(
      async ({ worker, site, points, job }) => {
        const w = ((globalThis as unknown as { __ballotWorker?: Worker }).__ballotWorker ??= new Worker(worker, { name: "varada-ballot" }));
        const t0 = performance.now();
        const res = await new Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }>((resolve) => {
          w.onmessage = (ev) => resolve(ev.data);
          w.onerror = (ev) => resolve({ ok: false, error: ev.message });
          w.postMessage({
            id: 1,
            job: { ...job, pk: { x: BigInt(job.pk.x), y: BigInt(job.pk.y) }, pollId: BigInt(job.pollId) },
            assets: { circuitUrl: `${site}noir/ballot.json`, srsUrl: `${site}noir/ballot-srs.json`, srsPoints: points },
          });
        });
        if (!res.ok) throw new Error(res.error);
        const out = res.result as { bytes: string; ex: bigint; ey: bigint; c: bigint; timings: unknown; proof: unknown };
        return { bytes: out.bytes, ex: String(out.ex), ey: String(out.ey), c: String(out.c), timings: out.timings, proof: out.proof, wallMs: Math.round(performance.now() - t0) };
      },
      {
        worker: `${SITE}_next/static/chunks/${WORKER_CHUNK}`,
        site: SITE,
        points: BALLOT_SRS_POINTS,
        job: { ...job, pk: { x: job.pk.x.toString(), y: job.pk.y.toString() }, pollId: job.pollId.toString() },
      },
    );
    return { ...r, bytes: r.bytes as Hex, ex: BigInt(r.ex), ey: BigInt(r.ey), c: BigInt(r.c), timings: r.timings as NoirBallotResult["timings"], proof: r.proof as NoirBallotResult["proof"] };
  };

  it("builds and proves ballots in the browser that the deployed scheme accepts and the test key decrypts", async () => {
    const ref = { scheme: SCHEME, governor: GOVERNOR, token: TOKEN, scope };
    const info = await readNoirPoll(pub, ref);
    expect(info.pk).toEqual(key.pk);
    expect(info.isOpen).toBe(true);

    const voters = [0x7b0001n, 0x7b0002n, 0x7b0003n].map((n) => getAddress(`0x${n.toString(16).padStart(40, "0")}`));
    const choices = [5, 0, 7];
    const runs: (NoirBallotResult & { wallMs: number })[] = [];
    for (let i = 0; i < voters.length; i++) {
      const voter = voters[i]!;
      const adapter = noirVoteAdapter({
        chainId: 8453,
        prove: true,
        // The record's scheme and pins, plus this run's TEST key (fork only).
        trust: () => ({ scheme: SCHEME, keys: { ...noirTrustOf(cfg.deployment).keys, [info.keyId]: key.pk } }),
        readPoll: (k) => readNoirPoll(pub, k),
        build: async (job) => {
          const r = await browserBuild(job);
          runs.push(r);
          return r;
        },
      });
      const call = await adapter.buildCall({ scheme: SCHEME, governor: GOVERNOR, token: TOKEN, scope, choice: choices[i]!, voter });
      await as(voter, () => wallet.writeContract({ account: voter, address: SCHEME, ...schemeContractFor("noir"), ...call, chain: base } as Parameters<typeof wallet.writeContract>[0]));
    }

    for (const r of runs) {
      expect(r.proof).toEqual({ ok: true, proofBytes: 7616 });
      expect(r.timings.proveMs).toBeGreaterThan(0);
    }
    const [cold, ...warm] = runs;
    console.info(
      `in-browser (headless Chrome, bb.js 1 thread): cold ballot ${cold!.wallMs} ms (execute ${cold!.timings.executeMs} ms, prove ${cold!.timings.proveMs} ms incl. bb.js start-up, verify ${cold!.timings.verifyMs} ms); ` +
        `warm ballots ${warm.map((w) => `${w.wallMs} ms (execute ${w.timings.executeMs}, prove ${w.timings.proveMs}, verify ${w.timings.verifyMs})`).join(", ")}`,
    );

    const ballots = await readNoirBallots(pub, { ...ref, fromBlock });
    expect(ballots.map((b) => b.voter)).toEqual(voters);
    expect(ballots.map((b) => decryptChoice(key.sk, b, info.pollId, optionCount))).toEqual(choices);
    for (let i = 0; i < runs.length; i++) expect(decodeNoirBallot(runs[i]!.bytes)).toEqual({ ex: ballots[i]!.ex, ey: ballots[i]!.ey, c: ballots[i]!.c });
    const count = await pub.readContract({ address: SCHEME, abi: noirVotingSchemeAbi, functionName: "ballotCount", args: [GOVERNOR, TOKEN, scope] });
    expect(count).toBe(3n);
    // The worker asked nothing beyond this site: no CRS CDN, no relayer, no other host.
    const hosts = [...new Set(requests.filter((u) => !u.startsWith("data:")).map((u) => new URL(u).host))];
    expect(hosts).toEqual([`127.0.0.1:${PORT}`]);
    console.info(`worker requests: ${[...new Set(requests.map((u) => (u.startsWith("data:") ? "data:" : new URL(u).pathname.replace(PREFIX, ""))))].join(", ")}`);
    expect(consoleLines.filter((l) => /aztec-cdn|aztec-labs|relayer/i.test(l))).toEqual([]);
  }, 600_000);

  it("boots the Base build on the governance page, reading Base contracts from the fork", async () => {
    const ctx = await browser.newContext();
    // The user's "Direct to my RPC" setting, pointed at the fork: no anon network in this run.
    await ctx.addInitScript((rpc) => {
      localStorage.setItem("varada:privacy", JSON.stringify({ routeIndexer: false, introSeen: true, rpcUrls: [rpc], directMode: true }));
    }, RPC!);
    const d = cfg.deployment;
    // The config.json a Base release ships (no indexer here: the app falls back to chain reads).
    await ctx.route("**/config.json", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          chainId: 8453,
          indexerUrls: ["http://127.0.0.1:9"],
          ensParentName: "varada.eth",
          factoryAddress: d.factory,
          factoryDeployBlock: Number(d.deployBlock),
          vaultAddress: d.feeVault,
          governorAddress: d.epochGovernor,
          donationDistributorAddress: d.donationDistributor,
          profileRegistryAddress: d.profileRegistry,
          votingSchemeAddress: d.votingScheme,
          takeoverGovernorAddress: d.takeoverGovernor,
          curatorRegistryAddress: d.curatorRegistry,
        }),
      }),
    );
    const p = await ctx.newPage();
    const errors: string[] = [];
    const calls: { to?: string; method: string }[] = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("console", (m) => m.type() === "error" && /chain not configured|ChainMismatch|chainId/i.test(m.text()) && errors.push(m.text()));
    p.on("request", (r) => {
      if (!r.url().startsWith(RPC!) || r.method() !== "POST") return;
      const body = r.postDataJSON() as { method: string; params?: { to?: string }[] } | { method: string; params?: { to?: string }[] }[];
      for (const b of Array.isArray(body) ? body : [body]) calls.push({ method: b.method, to: b.params?.[0]?.to?.toLowerCase() });
    });
    await p.goto(`${SITE}governance/`, { waitUntil: "load" });
    await p.waitForTimeout(8_000);
    expect(errors).toEqual([]);
    const toFactoryOrGovernor = calls.filter((c) => c.method === "eth_call" && (c.to === d.factory.toLowerCase() || c.to === d.epochGovernor.toLowerCase() || c.to === "0xca11bde05977b3631167028862be2a173976ca11"));
    expect(toFactoryOrGovernor.length).toBeGreaterThan(0);
    console.info(`governance page on the Base fork: ${calls.length} RPC calls (${[...new Set(calls.map((c) => c.method))].join(", ")}), no page errors`);
    await ctx.close();
  }, 120_000);
});
